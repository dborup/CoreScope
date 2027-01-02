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
 *   1. the full node page of A: its two badges (links, depends) with their
 *      sentences (the real 95 %, the window "in the last 7 days", "41
 *      repeaters ... A second path would help"); B: Main hub (bridge score
 *      as the page's percent) and Key relay; C: no badge block. At 1280 the
 *      sentences are visible and a pill opens the Areas (DAGI) tab; at 375
 *      the pills sit under the name and one tap opens the sentences and the
 *      Areas link. One badge request for the whole visit; no sideways
 *      scroll; label contrast >= 4.5:1; the short labels drop "Region" and
 *      "Landsdel";
 *   2. the jump when the answer is slow (600 ms): the node's key moves down
 *      by at most the badge block, which at 375 is the pills' row (review
 *      F3); the request starts with the route, before the page is drawn;
 *   3. the side pane (#/nodes?node=D, desktop only: phones open the full
 *      page): all four badges in the order links, hub, busiest, depends;
 *   4. My Mesh with D and C: D's card shows one line, two pills and "+2" on
 *      a wide card, one whole pill and "+3" on a phone (review F4); a tap
 *      opens the sentences (the hash stays on Home); C's card shows
 *      nothing.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-node-badges-1780-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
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
  const links = (share, l, o, packets) => ({ kind: 'links', area: l, other: o, share, packets, hours: 168 });
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    rules: { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 },
    nodes: [
      { pubkey: a, badges: [links(0.95, NJ, MJ, 1234), { kind: 'depends', area: AAL, cutOff: 41 }] },
      { pubkey: b, badges: [{ kind: 'hub', area: AAL, score: 0.123 }, { kind: 'busiest', area: AAL, passedOn: 812 }] },
      { pubkey: d, badges: [links(0.36, VSS, KBH, 400), { kind: 'hub', area: AAL, score: 0.2 }, { kind: 'busiest', area: AAL, passedOn: 90 }, { kind: 'depends', area: VSS, cutOff: 3 }] },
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
    await page.route((u) => u.pathname === '/api/analytics/node-badges', async (route) => {
      badgeReqs.push(Date.now());
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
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
      await step(tag + ': the node page shows each badge, its sentence and its link to the Areas tab', async () => {
        const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        await page.route((u) => [B, C].includes(u.pathname.split('/').pop().toLowerCase()) && u.pathname.startsWith('/api/nodes/'), async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          json.node.area_relay_24h = { relayed: 4882, passedOn: json.node.public_key.toLowerCase() === B ? 812 : 0 };
          await route.fulfill({ response, json });
        });
        // #2072: the long paragraph under Last Relayed is gone; the short line stays.
        const noParagraph = async () => {
          assert.strictEqual(await page.locator('.node-area-relay').count(), 0, 'the old paragraph element is back');
          const row = await page.locator('td:has-text("Last Relayed") + td').textContent({ timeout: 3000 });
          assert.ok(!/Relayed [\d,]+ packets?|Another repeater|passing on|Key relay|We only see routes/.test(row), 'the old paragraph text is back: ' + row);
          assert.match(row, /, excluding adverts\)/);
        };
        const slot = '.node-full-card [data-node-badges]:not([hidden])';
        const tap = (sel) => (size.touch ? tapWhenSettled(page, sel, { minHeight: 24 }) : page.click(sel));
        // The sentences: visible on a wide screen, one tap away on a phone.
        const openWhys = async () => {
          if (!size.touch) return;
          await tap(slot + ' .node-badges-fold > summary');
          await page.waitForFunction((s) => document.querySelector(s + ' .node-badges-fold').open, slot, { timeout: 5000 });
        };
        const kindsOf = () => page.$$eval(slot + ' .node-badge', (p) => p.map((x) => x.dataset.kind));
        const whys = () => page.$$eval(slot + ' .node-badge-why', (p) => p.map((x) => x.textContent));
        try {
          await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector(slot + ' .node-badge', { timeout: 15000 });
          if (size.touch) {
            assert.strictEqual(await page.$$eval(slot + ' .node-badges-fold:not([open])', (d) => d.length), 1, 'the sentences start folded on a phone');
            const room = await page.$eval(slot + ' .node-badges-fold', (d) => d.getBoundingClientRect().height - d.querySelector('summary').getBoundingClientRect().height);
            assert.ok(room < 1, 'folded sentences take no room: ' + room);
          }
          assert.deepStrictEqual(await kindsOf(), ['links', 'depends']);
          assert.strictEqual(await page.$eval(slot + ' .node-badge-label', (l) => l.textContent), 'Links Nordjylland and Midtjylland');
          const ratio = await labelContrast(page, slot + ' .node-badge');
          assert.ok(ratio >= 4.5, 'label contrast ' + ratio.toFixed(2));
          await shot(page, 'node-page-links-depends-' + size.name + '-' + theme);
          await openWhys();
          const wA = await whys();
          assert.strictEqual(wA[0], 'Carries 95% of the traffic heard between Region Nordjylland and Region Midtjylland (1,234 packets crossed in the last 7 days).');
          assert.strictEqual(wA[1], '41 repeaters have their only known link to the rest of the mesh through this one. A second path would help.');
          assert.ok(await noSideways(page), 'no sideways scroll');
          if (size.touch) await shot(page, 'node-page-links-depends-open-' + size.name + '-' + theme);

          // B: hub and busiest, by a hash change (no new badge request).
          await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, B);
          await page.waitForFunction((k) => {
            const host = document.querySelector('[data-node="' + k + '"], [data-node="' + k.toUpperCase() + '"]');
            const s = host && host.querySelector('[data-node-badges]:not([hidden])');
            return s && s.querySelectorAll('.node-badge').length === 2;
          }, B, { timeout: 15000 });
          assert.deepStrictEqual(await kindsOf(), ['hub', 'busiest']);
          assert.strictEqual(await page.locator(slot + ' [data-kind="busiest"] .node-badge-label').textContent(), 'Key relay in Aalborg');
          await openWhys();
          const wB = await whys();
          assert.match(wB[0], /shortest routes go through this repeater than through any other in Aalborg \(bridge score 12\.3%\)/);
          assert.match(wB[1], /^Other repeaters passed on 812 packets from this one in the last 24 hours\..*Aalborg/);
          await noParagraph();
          assert.ok(await noSideways(page));
          await shot(page, 'node-page-hub-busiest-' + size.name + '-' + theme);

          // C: no badge, no block.
          await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, C);
          await page.waitForFunction((k) => !!document.querySelector('[data-node="' + k + '"] [data-node-badges], [data-node="' + k.toUpperCase() + '"] [data-node-badges]'), C, { timeout: 15000 });
          assert.strictEqual(await page.$$eval(slot, (s) => s.length), 0, 'no badge block for C');

          await noParagraph();
          assert.ok(await noSideways(page));

          // D: long landsdel names wrap; the Areas link opens the tab.
          await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, D);
          await page.waitForFunction((s) => document.querySelectorAll(s + ' .node-badge').length === 4, slot, { timeout: 15000 });
          assert.ok(await noSideways(page), 'long landsdel names wrap, no sideways scroll');
          const pillBox = await page.$eval(slot + ' .node-badge', (p) => { const r = p.getBoundingClientRect(); return { right: r.right, w: window.innerWidth }; });
          assert.ok(pillBox.right <= pillBox.w, 'the pill fits the screen: ' + JSON.stringify(pillBox));
          await shot(page, 'node-page-all-four-' + size.name + '-' + theme);
          await openWhys();
          const link = size.touch ? slot + ' a.node-badge-area' : slot + ' a.node-badge[data-kind="links"]';
          await tap(link);
          await page.waitForFunction(() => location.hash.startsWith('#/analytics'), null, { timeout: 15000 });
          const hash = await page.evaluate(() => location.hash);
          assert.ok(/tab=dagi-areas/.test(hash) && /landsdel=218538/.test(hash), hash);
          assert.strictEqual(badgeReqs.length, 1, 'one badge request for the whole visit, got ' + badgeReqs.length);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });

      await step(tag + ': a slow answer moves the page by at most the badge block (F3)', async () => {
        const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: size.viewport, touch: size.touch, theme, delayMs: 600 });
        try {
          const t0 = Date.now();
          await page.goto(BASE + '/#/nodes/' + D, { waitUntil: 'domcontentloaded' });
          const key = '.node-full-card .node-detail-key';
          await page.waitForSelector(key, { timeout: 15000 });
          const drawnAt = Date.now();
          const before = await page.$eval(key, (k) => k.getBoundingClientRect().top + window.scrollY);
          const hadBadges = await page.$$eval('.node-full-card [data-node-badges]:not([hidden])', (s) => s.length);
          await page.waitForSelector('.node-full-card [data-node-badges]:not([hidden]) .node-badge', { timeout: 15000 });
          const after = await page.$eval(key, (k) => k.getBoundingClientRect().top + window.scrollY);
          const block = await page.$eval('.node-full-card [data-node-badges]', (s) => {
            const r = s.getBoundingClientRect(), cs = getComputedStyle(s.firstChild);
            return r.height + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
          });
          const pills = size.touch ? await page.$eval('.node-full-card .node-badges-fold > summary', (x) => x.getBoundingClientRect().height) : null;
          const jump = after - before;
          console.log('     jump with a 600 ms answer at ' + size.name + ': ' + jump.toFixed(0) + ' px (block ' + block.toFixed(0) + ' px' +
            (pills != null ? ', pills row ' + pills.toFixed(0) + ' px' : '') + '); badges in at first drawing: ' + (hadBadges ? 'yes' : 'no') +
            '; request started ' + (badgeReqs[0] - t0) + ' ms after navigation, page drawn after ' + (drawnAt - t0) + ' ms');
          assert.ok(badgeReqs[0] <= drawnAt, 'the request starts with the route, before the page is drawn');
          assert.ok(jump <= block + 1, 'jump ' + jump + ' > block ' + block);
          if (size.touch) assert.ok(jump <= pills + 16, 'on a phone the jump is the pills row: ' + jump + ' vs ' + pills);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });

      if (!size.touch) {
        const fold = '#nodesRight [data-node-badges]:not([hidden]) .node-badges-fold';
        // #1390: hold the actual debounced refresh until pointerdown.
        const holdTheme = (page) => page.addInitScript(() => {
          window.addEventListener('theme-refresh', function hold(e) {
            if (!window._customizerV2?.initDone || !Number.isFinite(e.detail?.changedAt)) return;
            window.removeEventListener('theme-refresh', hold);
            e.stopImmediatePropagation();
            window.__bootTheme = e.detail;
          });
        });
        const clickAcrossTheme = async (page, original, timestamp = false) => {
          await original.evaluate((d, mode) => d.addEventListener('pointerdown', () => {
            if (mode) window.dispatchEvent(new CustomEvent('timestamp-mode-changed'));
            else window.dispatchEvent(new CustomEvent('theme-refresh', { detail: window.__bootTheme }));
          }, { once: true }), timestamp);
          await page.click(fold + ' > summary', { delay: 140 }); // hold the mouse down across the refresh
        };
        await step(tag + ': a click across the startup refresh opens the side pane badges in order', async () => {
          const { ctx, page, errors } = await newCtx({ viewport: size.viewport, theme });
          try {
            // #1390: draw with the theme applied, then deliver its debounced
            // refresh during the press, regardless of how fast the host is.
            await holdTheme(page);
            await page.route((u) => u.pathname.toLowerCase() === '/api/nodes/' + D, async (route) => {
              await page.waitForFunction(() => window.__bootTheme);
              await route.continue();
            });
            await page.goto(BASE + '/#/nodes?node=' + D, { waitUntil: 'domcontentloaded' });
            // The pane is narrow on a wide screen too: the sentences start folded.
            await page.waitForSelector(fold + ' > summary', { timeout: 20000 });
            assert.strictEqual(await page.$eval(fold, (d) => d.open), false, 'the pane starts folded');
            const original = await page.$(fold);
            await clickAcrossTheme(page, original);
            assert.ok(await original.evaluate((d) => d.isConnected), 'startup refresh replaced the fold during the click');
            await page.waitForFunction((s) => document.querySelector(s).open, fold, { timeout: 5000 });
            const kinds = await page.$$eval(fold + ' > summary .node-badge', (p) => p.map((x) => x.dataset.kind));
            assert.deepStrictEqual(kinds, ['links', 'hub', 'busiest', 'depends']);
            assert.match(await page.$eval('#nodesRight .node-badge-why', (x) => x.textContent), /^Carries 36% of the traffic heard between/);
            await shot(page, 'side-pane-' + size.name + '-' + theme);
            await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-changed')));
            await page.waitForFunction((d) => !d.isConnected, original, { timeout: 5000 });
            const refreshed = await page.waitForSelector(fold);
            await page.evaluate(() => window.dispatchEvent(new CustomEvent('timestamp-mode-changed')));
            await page.waitForFunction((d) => !d.isConnected, refreshed, { timeout: 5000 });
            assert.deepStrictEqual(errors, []);
          } finally { await ctx.close(); }
        });
        await step(tag + ': a theme applied after the pane was drawn preserves both clicks across redraws', async () => {
          const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: size.viewport, theme });
          try {
            await holdTheme(page);
            await page.route((u) => u.pathname === '/api/config/theme', async (route) => {
              await page.waitForSelector(fold);
              await route.continue();
            });
            await page.goto(BASE + '/#/nodes?node=' + D, { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => window.__bootTheme);
            const original = await page.waitForSelector(fold);
            await clickAcrossTheme(page, original);
            await page.waitForFunction((d) => !d.isConnected, original, { timeout: 5000 });
            const opened = await page.waitForSelector(fold);
            assert.ok(await opened.evaluate((d) => d.open), 'late theme lost the opening click');
            await clickAcrossTheme(page, opened, true);
            await page.waitForFunction((d) => !d.isConnected, opened, { timeout: 5000 });
            assert.strictEqual(await page.$eval(fold, (d) => d.open), false, 'redraw lost the closing click');
            await page.click(fold + ' > summary');
            assert.ok(await page.$eval(fold, (d) => d.open));
            await page.evaluate((k) => { location.hash = '#/nodes?node=' + k; }, A);
            await page.waitForSelector(fold + ' [data-kind="links"] .node-badge-label:text("Links Nordjylland")');
            assert.strictEqual(await page.$eval(fold, (d) => d.open), false, 'another repeater starts folded');
            assert.strictEqual(badgeReqs.length, 1, 'redraws reuse the badge request');
            assert.deepStrictEqual(errors, []);
          } finally { await ctx.close(); }
        });
      }

      await step(tag + ': My Mesh shows one line: two pills when both fit, else one whole pill and +N; a tap opens it', async () => {
        const myNodes = [D, B, C].map((k, i) => ({ pubkey: k, name: four[keys.indexOf(k)].name || 'n' + i, addedAt: '2026-11-01T00:00:00.000Z' }));
        const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: size.viewport, touch: size.touch, theme, myNodes });
        try {
          await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
          const card = (k) => '.my-node-card[data-key="' + k + '"]';
          if (size.touch) {
            for (const k of [D, B]) await tapWhenSettled(page, card(k) + ' .mm-compact-toggle');
          }
          await page.waitForSelector(card(D) + ' .mnc-badges:not([hidden]) summary', { timeout: 20000 });
          await page.waitForSelector(card(B) + ' .mnc-badges:not([hidden]) summary', { timeout: 20000 });
          await page.waitForSelector(card(C), { timeout: 20000 });
          assert.strictEqual(await page.$$eval(card(C) + ' .mnc-badges:not([hidden])', (s) => s.length), 0, 'no line for C');
          const lineOf = (k) => page.$eval(card(k) + ' .node-badges-line > summary', (x) => {
            const shown = (e) => e.getClientRects().length > 0;
            const pills = [...x.querySelectorAll('.node-badge')].filter(shown);
            return { pills: pills.length, more: [...x.querySelectorAll('.node-badge-more')].filter(shown).map((e) => e.textContent).join(),
              cut: pills.some((p) => { const l = p.querySelector('.node-badge-label'); return l.scrollWidth > l.clientWidth + 1 && l.clientWidth < 60; }),
              h: x.getBoundingClientRect().height };
          });
          // The fit is decided in a ResizeObserver callback after layout.
          const sum = card(D) + ' .node-badges-line > summary';
          await page.waitForFunction((sel) => document.querySelector(sel).classList.contains('is-one'), sum, { timeout: 5000 });
          const d = await lineOf(D);
          assert.strictEqual(d.pills, 1, 'the long Links label leaves no room for a whole second pill: ' + JSON.stringify(d));
          assert.strictEqual(d.more, '+3');
          assert.ok(!d.cut, 'no pill cut to a few letters');
          assert.ok(d.h < 34, 'one line high: ' + d.h);
          const b = await lineOf(B);
          assert.ok(!b.cut, 'B: no pill cut to a few letters');
          assert.ok((b.pills === 2 && b.more === '') || (b.pills === 1 && b.more === '+1'), 'B: ' + JSON.stringify(b));
          if (!size.touch) assert.strictEqual(b.pills, 2, 'two short pills fit a wide card');
          assert.ok(await noSideways(page), 'no sideways scroll');
          await page.$eval(card(D), (el) => el.scrollIntoView({ block: 'center' }));
          await shot(page, 'my-mesh-line-' + size.name + '-' + theme);
          if (size.touch) await tapWhenSettled(page, sum, { minHeight: 24 });
          else await page.click(sum);
          await page.waitForFunction((sel) => document.querySelector(sel).parentElement.open, sum, { timeout: 5000 });
          assert.ok((await page.evaluate(() => location.hash)).startsWith('#/home'), 'the tap opens the line, not the node');
          assert.strictEqual(await page.$$eval(card(D) + ' .node-badges-line .node-badge-why', (w) => w.length), 4);
          assert.strictEqual(await page.$eval(card(D) + ' .node-badges-line .node-badge-name', (w) => w.textContent), 'Links Vest- og Sydsjælland and Københavns omegn');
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
