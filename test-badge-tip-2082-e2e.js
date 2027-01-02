#!/usr/bin/env node
/* #2082 — E2E: the badge's first sentence as a tip on a computer.
 *
 * GET /api/analytics/node-badges is answered by a hand-made fixture (page.route)
 * for two real repeaters of the fixture server: A holds all five kinds
 * (links, hub, busiest, depends, firewall), C holds Firewall "no
 * unscoped flood seen". Everything else is the real server.
 *
 *   1280x800 (mouse): the wide node page has no tip (its sentence stands
 *     under each badge); on Tools › Badges the tip shows when the pointer
 *     rests on a row (all five kinds) but not while Why? is open; on My Mesh
 *     hover and the line's focus show it. 700x800 (mouse): the closed fold
 *     shows it, an open one does not. The tip sits below the badge and
 *     never covers it, says the first sentence as text, and goes with the
 *     pointer. The name is Firewall on all three pages.
 *   375x560 (touch): the tip never shows (a tap opens the whole text: the
 *     fold's first sentence is the same one); no sideways scroll.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-badge-tip-2082-e2e.js
 * Screenshots go to $SHOT_DIR when set, light and dark.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';
const ODENSE = { layer: 'kommune', param: 'kommune', code: '0461', name: 'Odense' };
const AARHUS = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus' };
const RULES = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2,
  hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3,
  firewall: { maxHop: 4, minOffered: 10, minExpect: 10, minExpectKeep: 8, minNear: 30, minScopedFar: 5, minScoped: 30, days: 7 } };
const LEAD = {
  links: 'Carries 42% of the traffic heard between Region Fyn and Region Jylland (120 packets crossed in the last 7 days)',
  hub: 'More of the mesh’s shortest routes go through this repeater than through any other in Odense (bridge score 20.0%)',
  busiest: 'Other repeaters passed on 70 packets from this one in the last 24 hours',
  depends: '4 repeaters have their only known link to the rest of the mesh through this one',
  firewall: 'Passes on messages without a region only from nearby (up to 3 hops)',
  firewallNone: 'No messages without a region seen passed on',
};

function fixture(a, c) {
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z', firewallAt: '2026-12-25T05:00:10Z',
    rules: RULES,
    nodes: [
      { pubkey: a, badges: [
        { kind: 'links', area: { layer: 'region', param: 'region', code: '1', name: 'Region Fyn' }, other: { layer: 'region', param: 'region', code: '2', name: 'Region Jylland' }, share: 0.42, packets: 120, hours: 168 },
        { kind: 'hub', area: ODENSE, score: 0.2 },
        { kind: 'busiest', area: ODENSE, passedOn: 70 },
        { kind: 'depends', area: ODENSE, cutOff: 4 },
        { kind: 'firewall', area: ODENSE, variant: 'upToHop', hop: 3, offered: 4906, near: 1760, scoped: 667, hours: 168 }] },
      { pubkey: c, badges: [{ kind: 'firewall', area: AARHUS, variant: 'noUnscoped', offered: 4906, scoped: 667, hours: 168 }] },
    ].sort((x, y) => (x.pubkey < y.pubkey ? -1 : 1)),
  };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#2082 badge tip E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const reps = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name && !/odense|aarhus/i.test(n.name));
  assert.ok(reps.length >= 2, 'the fixture has at least 2 named repeaters');
  const [A, C] = reps.slice(0, 2).map((n) => n.public_key.toLowerCase());
  const nameC = reps[1].name;

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block', colorScheme: o.theme || 'light' });
    await ctx.addInitScript((args) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-user-level', 'experienced');
          localStorage.setItem('meshcore-theme', args.theme);
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
          if (args.myNodes) localStorage.setItem('meshcore-my-nodes', JSON.stringify(args.myNodes));
        }
      } catch (_) {}
    }, { myNodes: o.myNodes || null, theme: o.theme || 'light' });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    const body = JSON.stringify(fixture(A, C));
    await page.route((u) => u.pathname === '/api/analytics/node-badges', (r) => r.fulfill({ status: 200, contentType: 'application/json', body }));
    return { ctx, page, errors };
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  // The tip that follows the badge's pill (or sits in the row): visible, its
  // text, and whether its box is clear of the pill's box.
  const tipState = (page, sel) => page.evaluate((s) => {
    const host = document.querySelector(s);
    const tip = host.nextElementSibling && host.nextElementSibling.classList.contains('node-badge-tip') ? host.nextElementSibling : host.querySelector('.node-badge-tip');
    const cs = getComputedStyle(tip), tb = tip.getBoundingClientRect(), hb = host.getBoundingClientRect();
    return { shown: cs.display !== 'none' && tb.height > 0, text: tip.textContent, clear: tb.top >= hb.bottom - 0.5 || tb.bottom <= hb.top + 0.5 || tb.left >= hb.right || tb.right <= hb.left };
  }, sel);

  const desk = { viewport: { width: 1280, height: 800 } };
  const phone = { viewport: { width: 375, height: 560 }, touch: true };
  for (const theme of ['light', 'dark']) {
    await step('1280x800 ' + theme + ': node page: the sentence stands under each badge, so there is no tip', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({ theme }, desk));
      const slot = '.node-full-card [data-node-badges]:not([hidden])';
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(slot + ' .node-badge[data-kind="firewall"]', { timeout: 15000 });
        assert.strictEqual(await page.$eval(slot + ' .node-badge[data-kind="firewall"] .node-badge-label', (l) => l.textContent), 'Firewall');
        assert.strictEqual(await page.$$eval('.node-badge-tip', (t) => t.length), 0, 'no tip element');
        await page.hover(slot + ' .node-badge[data-kind="firewall"]');
        await page.keyboard.press('Shift');
        await page.focus(slot + ' a.node-badge[data-kind="firewall"]');
        assert.strictEqual(await page.$$eval('.node-badge-tip', (t) => t.length), 0, 'no tip on hover or focus');
        const why = await page.$$eval(slot + ' .node-badge-why', (w) => w.map((x) => x.textContent));
        assert.ok(why[4].startsWith(LEAD.firewall + '.'), 'the sentence is in view');
        assert.ok(await page.$eval(slot + ' .node-badge-why', (w) => w.getBoundingClientRect().height > 0));
        await shot(page, 'tip-node-page-' + theme + '-1280x800');
        assert.ok(await noSideways(page));
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step('700x800 ' + theme + ' (mouse): the closed fold shows the tip on hover for the badge; an open fold does not', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({ theme }, { viewport: { width: 700, height: 800 } }));
      const slot = '.node-full-card [data-node-badges]:not([hidden])';
      const fw = slot + ' .node-badges-fold > summary .node-badge[data-kind="firewall"]';
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(fw, { timeout: 15000 });
        await page.hover(fw);
        const st = await tipState(page, fw);
        assert.strictEqual(st.shown, true);
        assert.strictEqual(st.text, LEAD.firewall);
        assert.ok(st.clear);
        await shot(page, 'tip-fold-' + theme + '-700x800');
        // N2: on another pill the tip stands under that pill, not at the line's left edge, and inside the window.
        // the pill furthest from the line's left edge (they wrap, so not always the last one)
        const kindFar = await page.$$eval(slot + ' .node-badges-fold > summary .node-badge', (ps) => ps.reduce((m, p) => (p.getBoundingClientRect().left > m.l ? { l: p.getBoundingClientRect().left, k: p.getAttribute('data-kind') } : m), { l: -1, k: '' }).k);
        const last = slot + ' .node-badges-fold > summary .node-badge[data-kind="' + kindFar + '"]';
        await page.hover(last);
        const at = await page.evaluate((s) => {
          const h = document.querySelector(s), t = h.nextElementSibling, hb = h.getBoundingClientRect(), tb = t.getBoundingClientRect();
          return { shown: getComputedStyle(t).display !== 'none', dx: Math.abs(tb.left - hb.left), inside: tb.left >= 0 && tb.right <= window.innerWidth, right: tb.right, text: t.textContent };
        }, last);
        assert.strictEqual(at.shown, true);
        assert.strictEqual(at.text, LEAD[kindFar] || LEAD.firewall);
        assert.ok(at.inside, 'inside the window');
        const first = await page.$eval(slot + ' .node-badges-fold > summary .node-badge', (p) => p.getBoundingClientRect().left);
        const lastLeft = await page.$eval(last, (p) => p.getBoundingClientRect().left);
        assert.ok(lastLeft - first > 40, 'the hovered pill is not the first one: ' + (lastLeft - first));
        assert.ok(at.dx <= 2 || at.right >= 690, 'under the pill the pointer is on (or pulled back from the window edge): dx=' + at.dx);
        await page.click(slot + ' .node-badges-fold > summary', { position: { x: 3, y: 3 } });
        await page.waitForFunction(() => document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        await page.hover(fw);
        assert.strictEqual((await tipState(page, fw)).shown, false, 'not while the sentences are open');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step('1280x800 ' + theme + ': My Mesh: hover and keyboard focus on the line show the tip', async () => {
      const myNodes = [{ pubkey: C, name: nameC, addedAt: '2026-11-01T00:00:00.000Z' }];
      const { ctx, page, errors } = await newCtx(Object.assign({ theme, myNodes }, desk));
      const card = '.my-node-card[data-key="' + C + '"]';
      const pillSel = card + ' .node-badges-line > summary .node-badge';
      try {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(card + ' .mnc-badges:not([hidden]) summary', { timeout: 20000 });
        assert.strictEqual(await page.$eval(pillSel + ' .node-badge-label', (l) => l.textContent), 'Firewall');
        await page.hover(pillSel);
        const st = await tipState(page, pillSel);
        assert.strictEqual(st.shown, true);
        assert.strictEqual(st.text, LEAD.firewallNone);
        assert.ok(st.clear);
        await shot(page, 'tip-my-mesh-' + theme + '-1280x800');
        await page.mouse.move(5, 5);
        assert.strictEqual((await tipState(page, pillSel)).shown, false);
        await page.keyboard.press('Shift');
        await page.focus(card + ' .node-badges-line > summary');
        await page.keyboard.press('Shift');
        assert.strictEqual((await tipState(page, pillSel)).shown, true, 'the line\'s focus shows the first badge\'s tip');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step('1280x800 ' + theme + ': Tools › Badges: the name, the tip on a row\'s hover for all five kinds, none while Why? is open', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({ theme }, desk));
      try {
        await page.goto(BASE + '/#/tools/badges?kind=firewall', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-card', { timeout: 20000 });
        assert.strictEqual(await page.$eval('.badges-filter[data-kind="firewall"] .badges-filter-name', (n) => n.textContent), 'Firewall');
        await page.goto(BASE + '/#/tools/badges', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-card[data-pubkey="' + A + '"]', { timeout: 20000 });
        const card = '.badges-card[data-pubkey="' + A + '"]';
        assert.strictEqual(await page.$eval(card + ' .badges-row[data-kind="firewall"] .badges-row-label', (l) => l.textContent), 'Firewall');
        for (const kind of ['links', 'hub', 'busiest', 'depends', 'firewall']) {
          const row = card + ' .badges-row[data-kind="' + kind + '"]';
          assert.strictEqual(await page.$eval(row + ' .node-badge-tip', (t) => getComputedStyle(t).display), 'none', kind + ' hidden at rest');
          await page.hover(row);
          const tip = await page.$eval(row + ' .node-badge-tip', (t) => ({ shown: getComputedStyle(t).display !== 'none', text: t.textContent }));
          assert.deepStrictEqual(tip, { shown: true, text: LEAD[kind] }, kind);
          if (kind === 'firewall') await shot(page, 'tip-badges-page-' + theme + '-1280x800');
        }
        // N1: the tip never covers this card's "Why?" (last row: it goes above).
        for (const kind of ['links', 'firewall']) {
          const row = card + ' .badges-row[data-kind="' + kind + '"]';
          await page.hover(row);
          const ov = await page.evaluate((a) => {
            const t = document.querySelector(a.row + ' .node-badge-tip').getBoundingClientRect(), w = document.querySelector(a.card + ' .badges-why > summary').getBoundingClientRect();
            return t.bottom > w.top && t.top < w.bottom && t.right > w.left && t.left < w.right;
          }, { row, card });
          assert.strictEqual(ov, false, kind + ' tip does not cover Why?');
        }
        await page.click(card + ' .badges-why > summary');
        await page.waitForFunction((c) => document.querySelector(c + ' .badges-why').open, card, { timeout: 3000 });
        await page.hover(card + ' .badges-row[data-kind="firewall"]');
        assert.strictEqual(await page.$eval(card + ' .badges-row[data-kind="firewall"] .node-badge-tip', (t) => getComputedStyle(t).display), 'none', 'not while Why? is open');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step('375x560 ' + theme + ' (touch): no tip on a tap; the fold opens with the same first sentence', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({ theme }, phone));
      const slot = '.node-full-card [data-node-badges]:not([hidden])';
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(slot + ' .node-badge[data-kind="firewall"]', { timeout: 15000 });
        const shown = () => page.$$eval('.node-badge-tip', (t) => t.filter((x) => getComputedStyle(x).display !== 'none').length);
        assert.ok(await page.$$eval('.node-badge-tip', (t) => t.length) >= 5, 'the tips exist (closed fold)');
        assert.strictEqual(await shown(), 0, 'no tip before the tap, fold closed');
        await tapWhenSettled(page, slot + ' .node-badges-fold > summary', { minHeight: 24 });
        await page.waitForFunction(() => document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        assert.strictEqual(await shown(), 0, 'no tip on touch');
        const whys = await page.$$eval(slot + ' .node-badge-why', (w) => w.map((x) => x.textContent));
        assert.ok(whys[4].startsWith(LEAD.firewall + '.'), whys[4]);
        assert.ok(/not a prize and not a fault\.$/.test(whys[4]));
        assert.ok(await noSideways(page));
        // N3: a second tap closes the fold again; the tapped pill is "hovered" on touch, and with the fold
        // closed nothing but the (hover: hover) and (pointer: fine) guard keeps its tip hidden.
        await tapWhenSettled(page, slot + ' .node-badges-fold > summary .node-badge[data-kind="firewall"]', { minHeight: 20 });
        await page.waitForFunction(() => !document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        assert.strictEqual(await shown(), 0, 'no tip after the tap, fold closed again');
        await shot(page, 'tip-node-page-open-' + theme + '-375x560');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
