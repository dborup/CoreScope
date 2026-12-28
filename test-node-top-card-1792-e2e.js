#!/usr/bin/env node
/* #1792 — E2E: the order of the node page's top card, by measured
 * positions (bounding boxes), and the centred back arrow.
 *
 * Wanted, top to bottom: the name (with the owner line when the node has
 * an owner), the repeater badges (#1780), the role chips, the public key,
 * the buttons, then a thin line and "Is this your node? Claim it" in a
 * quieter colour (>= 4.5:1), still a 44 px target on touch. A node without
 * badges has no empty line between the name and the chips.
 *
 * Against the real server; GET /api/analytics/node-badges is answered by a
 * fixture in the server's shape (A: links + depends, C: none), accounts are
 * turned on by answering /api/account/config (and /api/account: signed in
 * or out), and the owner case adds ownerTier/ownerSince/ownerName to the
 * real /api/nodes/{key} answer. Covered at 1280x800 (mouse), 375x560 and
 * 360x640 (touch, real taps), light and dark:
 *   1. badges, no owner, signed out and signed in: the order above; the
 *      claim link once in the page, below the buttons, after a 1 px
 *      border; its contrast and touch height; no sideways scroll; the
 *      back arrow in the middle of its button (its own step);
 *   2. badges and a verified owner: the owner badge between the name and
 *      the badges, no claim link anywhere;
 *   3. no badges: the chips right under the name (no empty line);
 *   4. the badge sentences still fold open and shut (summary/details,
 *      aria-expanded of the summary's open state) on touch; the tab order
 *      in the card follows the positions; a theme-refresh redraw keeps the
 *      focus on the badges (#1543);
 *   5. the shift the late badges cause, at 375x560: from a cold start with
 *      a 600 ms answer (measured and bounded by the pills row) and from the
 *      list (the answer is already in: no shift, badges at first drawing).
 * Desktop also checks the side pane (#/nodes?node=A): the badges right
 * under the name; and 900x700 the slide-over: the badges first in its body.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-node-top-card-1792-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';

const AAL = { layer: 'kommune', param: 'kommune', code: '0851', name: 'Aalborg' };
const NJ = { layer: 'region', param: 'dkregion', code: '1081', name: 'Region Nordjylland' };
const MJ = { code: '1082', name: 'Region Midtjylland' };

let passed = 0, failed = 0;
async function step(name, fn) {
  // ONLY=<regex> runs the matching steps alone (local debugging).
  if (process.env.ONLY && !new RegExp(process.env.ONLY).test(name)) return;
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 12).join('\n     ')); }
}

// In the page: the boxes of the top card's parts (null when absent or not
// shown), the claim line's border and the claim link's contrast.
const MEASURE = () => {
  const card = document.querySelector('#nodeFullBody .node-full-card');
  if (!card) return null;
  const box = (sel) => {
    const e = card.querySelector(sel);
    if (!e || e.hidden || !e.getClientRects().length) return null;
    const r = e.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height };
  };
  const rgba = (c) => { const m = c.match(/[\d.]+/g).map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
  const lum = (c) => ['r', 'g', 'b'].map((k) => { const v = c[k] / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (el) => {
    let bg = null;
    for (let n = el; n && !bg; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c.a === 1) bg = c; }
    const fg = rgba(getComputedStyle(el).color);
    const [l1, l2] = [lum(fg), lum(bg || { r: 255, g: 255, b: 255 })].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  };
  const claim = card.querySelector('.owner-claim-line:not([hidden]) [data-testid="owner-claim"]');
  const line = card.querySelector('.owner-claim-line');
  const back = document.getElementById('nodeBackBtn');
  let arrow = null;
  if (back) {
    // The arrow's own box: its text range (the line box) and its glyph's ink
    // (canvas metrics in the button's font), both against the button's middle.
    const b = back.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(back);
    const t = range.getBoundingClientRect();
    const cs = getComputedStyle(back);
    const cv = document.createElement('canvas').getContext('2d');
    cv.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    const m = cv.measureText(back.textContent.trim());
    // Ink centre: the text box's baseline is at its top + ascent of the font box.
    const baseline = t.top + (t.height - (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)) / 2 + m.fontBoundingBoxAscent;
    const inkMid = baseline - (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
    arrow = { textDy: (t.top + t.bottom) / 2 - (b.top + b.bottom) / 2, textDx: (t.left + t.right) / 2 - (b.left + b.right) / 2,
      inkDy: inkMid - (b.top + b.bottom) / 2, h: b.height, w: b.width };
  }
  return {
    name: box('.node-detail-name'),
    owner: box('.owner-line:not(.owner-claim-line)'),
    badges: box('[data-node-badges]'),
    chips: box('div:has(> span.badge)'),
    key: box('.node-detail-key'),
    actions: box('.node-full-actions'),
    claimLine: box('.owner-claim-line'),
    claim: claim ? (() => { const r = claim.getBoundingClientRect(); return { top: r.top, h: r.height, contrast: contrast(claim) }; })() : null,
    border: line ? getComputedStyle(line).borderTopWidth + ' ' + getComputedStyle(line).borderTopStyle : null,
    claimsInPage: document.querySelectorAll('[data-testid="owner-claim"]').length,
    claimLinesInPage: document.querySelectorAll('.owner-claim-line').length,
    arrow,
    sideways: document.scrollingElement.scrollWidth > window.innerWidth + 1,
  };
};

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1792 node top card E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater');
  assert.ok(repeaters.length >= 3, 'the fixture has at least 3 repeaters');
  const A = repeaters[0].public_key.toLowerCase();
  const C = repeaters[2].public_key.toLowerCase();
  const FIX = {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z', rules: {},
    nodes: [{ pubkey: A, badges: [{ kind: 'links', area: NJ, other: MJ, share: 0.95, packets: 1234, hours: 168 }, { kind: 'depends', area: AAL, cutOff: 41 }] }],
  };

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
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', args.theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme });
    const page = await ctx.newPage();
    const errors = [], badgeReqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.route((u) => u.pathname === '/api/analytics/node-badges', async (route) => {
      badgeReqs.push(Date.now());
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FIX) });
    });
    // Accounts on; signed in or out.
    await page.route((u) => u.pathname === '/api/account/config', (route) => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200, sessionCookie: !!o.signedIn }) }));
    await page.route((u) => u.pathname === '/api/account', (route) => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify(o.signedIn ? { signedIn: true, identityPrefix: 'aabbccdd', myNodes: [], identities: [{ id: 'i1' }], limits: { maxMyNodes: 200 } } : { signedIn: false }) }));
    if (o.owner) {
      await page.route((u) => u.pathname.toLowerCase() === '/api/nodes/' + o.owner, async (route) => {
        const r = await route.fetch();
        const body = await r.json();
        Object.assign(body.node, { ownerTier: 'verified', ownerSince: '2026-12-01T10:00:00Z', ownerName: 'Station keeper' });
        route.fulfill({ response: r, body: JSON.stringify(body) });
      });
    }
    return { ctx, page, errors, badgeReqs };
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
    const file = path.join(SHOT_DIR, name + '.png');
    await page.screenshot({ path: file, fullPage: false });
    console.log('     screenshot ' + file);
  }
  const keyOf = (k) => '#nodeFullBody[data-node="' + k + '"], #nodeFullBody[data-node="' + k.toUpperCase() + '"]';
  async function openNode(page, k, o) {
    await page.goto(BASE + '/#/nodes/' + k, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(keyOf(k) + ' .node-full-card .node-full-actions', { timeout: 20000 });
    if (o.badges) await page.waitForSelector('#nodeFullBody [data-node-badges]:not([hidden]) .node-badge', { timeout: 15000 });
    if (o.claim) await page.waitForSelector('#nodeFullBody .owner-claim-line:not([hidden])', { timeout: 15000 });
    if (o.owner) await page.waitForSelector('#nodeFullBody [data-testid="owner-badge"]', { timeout: 15000 });
    return page.evaluate(MEASURE);
  }
  // a above b: a's bottom at or above b's top (1 px rounding).
  const above = (m, a, b) => assert.ok(m[a] && m[b] && m[a].bottom <= m[b].top + 1, a + ' above ' + b + ': ' + JSON.stringify({ [a]: m[a], [b]: m[b] }));
  function checkArrow(m, touch) {
    const a = m.arrow;
    assert.ok(a, 'the back button');
    assert.ok(Math.abs(a.textDy) <= 1, 'the arrow\'s line box is in the vertical middle: ' + JSON.stringify(a));
    assert.ok(Math.abs(a.textDx) <= 1, 'the arrow is in the horizontal middle: ' + JSON.stringify(a));
    assert.ok(Math.abs(a.inkDy) <= 2.5, 'the arrow\'s ink is in the vertical middle: ' + JSON.stringify(a));
    if (touch) assert.ok(a.h >= 44 && a.w >= 44, 'the back button is a finger target: ' + JSON.stringify(a));
  }

  const SIZES = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
    { name: '360x640', viewport: { width: 360, height: 640 }, touch: true },
  ];
  for (const size of SIZES) {
    for (const theme of ['light', 'dark']) {
      const tag = size.name + ' ' + theme;
      for (const signedIn of [false, true]) {
        await step(tag + (signedIn ? ' signed in' : ' signed out') + ': badges, no owner: name, badges, chips, key, buttons, claim line', async () => {
          const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, theme, signedIn });
          try {
            const m = await openNode(page, A, { badges: true, claim: true });
            above(m, 'name', 'badges');
            above(m, 'badges', 'chips');
            above(m, 'chips', 'key');
            above(m, 'key', 'actions');
            above(m, 'actions', 'claimLine');
            assert.strictEqual(m.owner, null, 'no owner line by the name');
            assert.strictEqual(m.claimsInPage, 1, 'the claim link once in the page');
            assert.strictEqual(m.claimLinesInPage, 1, 'one claim line, no hidden copy');
            assert.strictEqual(m.border, '1px solid', 'a thin line above the claim link');
            assert.ok(m.claim.contrast >= 4.5, 'claim contrast ' + m.claim.contrast.toFixed(2));
            assert.ok(m.claim.h >= (size.touch ? 44 : 24), 'claim target height ' + m.claim.h);
            assert.ok(!m.sideways, 'no sideways scroll');
            await shot(page, 'top-card-badges-no-owner-' + (signedIn ? 'in-' : 'out-') + size.name + '-' + theme);
            if (size.touch && !signedIn) {
              // The claim link is a real target: a tap opens the claim flow.
              await page.evaluate(() => document.querySelector('.owner-claim-line').scrollIntoView({ block: 'center' }));
              await tapWhenSettled(page, '.owner-claim-line [data-testid="owner-claim"]', { minHeight: 44 });
              await page.waitForFunction(() => location.hash.startsWith('#/account'), null, { timeout: 10000 });
            }
            assert.deepStrictEqual(errors, []);
          } finally { await ctx.close(); }
        });
      }

      await step(tag + ': the back arrow stands in the middle of its button', async () => {
        const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        try {
          checkArrow(await openNode(page, A, {}), size.touch);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });

      await step(tag + ': a verified owner stays by the name, above the badges; no claim link', async () => {
        const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, theme, owner: A });
        try {
          const m = await openNode(page, A, { badges: true, owner: true });
          above(m, 'name', 'owner');
          above(m, 'owner', 'badges');
          above(m, 'badges', 'chips');
          above(m, 'key', 'actions');
          assert.strictEqual(m.claimsInPage, 0, 'no claim link');
          assert.strictEqual(m.claimLine, null);
          await shot(page, 'top-card-owner-' + size.name + '-' + theme);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });

      await step(tag + ': no badges: the chips right under the name, no empty line', async () => {
        const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        try {
          const m = await openNode(page, C, { claim: true });
          // The answer is in (one request, already landed) and C has none.
          await page.waitForFunction(() => window.NodeBadges && window.NodeBadges.peek(location.hash.split('/')[2]) !== null, null, { timeout: 10000 });
          const m2 = await page.evaluate(MEASURE);
          assert.strictEqual(m2.badges, null, 'no badge block');
          const gap = m2.chips.top - m2.name.bottom;
          assert.ok(gap >= 0 && gap <= 8, 'the chips follow the name: gap ' + gap);
          assert.strictEqual(gap, m.chips.top - m.name.bottom, 'nothing moved');
          above(m2, 'actions', 'claimLine');
          await shot(page, 'top-card-no-badges-' + size.name + '-' + theme);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });

      await step(tag + ': the badges fold and unfold; tab order follows the positions; a redraw keeps the focus', async () => {
        const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        try {
          await openNode(page, A, { badges: true, claim: true });
          // Every cold load sends one theme-refresh (#1390): let it pass.
          await page.waitForTimeout(800);
          const order = await page.evaluate(() => {
            const card = document.querySelector('#nodeFullBody .node-full-card');
            return window.SlideOver.focusables(card).map((e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), t: (e.textContent || '').trim().slice(0, 20) }; });
          });
          for (let i = 1; i < order.length; i++) {
            const a = order[i - 1], b = order[i];
            assert.ok(b.top >= a.top - 1 && (b.top >= a.bottom - 1 || b.left >= a.left), 'tab order follows what is seen: ' + JSON.stringify([a, b]));
          }
          assert.ok(/Is this your node/.test(order[order.length - 1].t), 'the claim link is the card\'s last stop: ' + JSON.stringify(order.slice(-2)));
          const first = size.touch ? '#nodeFullBody [data-node-badges] .node-badges-fold > summary' : '#nodeFullBody [data-node-badges] a.node-badge';
          assert.ok(/Links|Nordjylland/.test(order[0].t), 'the badges are the card\'s first stop: ' + JSON.stringify(order[0]));
          if (size.touch) {
            const open = () => page.$eval('#nodeFullBody .node-badges-fold', (d) => d.open);
            assert.strictEqual(await open(), false, 'starts folded');
            await tapWhenSettled(page, first, { minHeight: 24 });
            await page.waitForFunction(() => document.querySelector('#nodeFullBody .node-badges-fold').open, null, { timeout: 5000 });
            const ax = await page.$eval(first, (s) => s.parentElement.open);
            assert.strictEqual(ax, true, 'open');
            await tapWhenSettled(page, first, { minHeight: 24 });
            await page.waitForFunction(() => !document.querySelector('#nodeFullBody .node-badges-fold').open, null, { timeout: 5000 });
          }
          // #1543: the focus on the badges survives a theme-refresh redraw.
          await page.focus(first);
          const marker = await page.evaluate(() => { const c = document.querySelector('#nodeFullBody .node-full-card'); c.__old1792 = true; return true; });
          assert.ok(marker);
          await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
          await page.waitForFunction(() => { const c = document.querySelector('#nodeFullBody .node-full-card'); return c && !c.__old1792; }, null, { timeout: 10000 });
          await page.waitForTimeout(100);
          const focus = await page.evaluate(() => {
            const a = document.activeElement;
            return { inBadges: !!(a && a.closest('[data-node-badges]')), t: a && (a.textContent || '').trim().slice(0, 30) };
          });
          assert.ok(focus.inBadges, 'the focus is back on the badges after the redraw: ' + JSON.stringify(focus));
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }
  }

  // The shift of the late badges, now that they stand under the name.
  for (const theme of ['light', 'dark']) {
    await step('375x560 ' + theme + ': cold start with a 600 ms badge answer: the key moves by at most the pills row', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme, delayMs: 600 });
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(keyOf(A) + ' .node-detail-key', { timeout: 20000 });
        const before = await page.$eval('#nodeFullBody .node-detail-key', (k) => k.getBoundingClientRect().top);
        const had = await page.$$eval('#nodeFullBody [data-node-badges]:not([hidden])', (s) => s.length);
        await page.waitForSelector('#nodeFullBody [data-node-badges]:not([hidden]) .node-badge', { timeout: 15000 });
        const after = await page.$eval('#nodeFullBody .node-detail-key', (k) => k.getBoundingClientRect().top);
        const pills = await page.$eval('#nodeFullBody .node-badges-fold > summary', (x) => x.getBoundingClientRect().height);
        console.log('     cold start, 600 ms answer, ' + theme + ': key moved ' + (after - before).toFixed(0) + ' px (pills row ' + pills.toFixed(0) + ' px), badges at first drawing: ' + (had ? 'yes' : 'no'));
        assert.ok(after - before <= pills + 16, 'the shift is the pills row: ' + (after - before) + ' vs ' + pills);
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step('375x560 ' + theme + ': from the list the badges are in at the first drawing: no shift', async () => {
      const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme });
      try {
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        const row = '#nodesBody tr[data-key="' + repeaters[0].public_key + '"]';
        await page.waitForSelector(row, { timeout: 20000 });
        await page.waitForFunction(() => window.NodeBadges && window.NodeBadges.peek('x') !== null, null, { timeout: 10000 });
        // Record the key's position at every change of the card from the
        // first drawing on.
        await page.evaluate(() => {
          window.__keyTops1792 = [];
          const note = () => {
            const k = document.querySelector('#nodeFullBody .node-detail-key');
            if (k) window.__keyTops1792.push({ top: k.getBoundingClientRect().top, badges: !!document.querySelector('#nodeFullBody [data-node-badges]:not([hidden])') });
          };
          new MutationObserver(note).observe(document.getElementById('app'), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
        });
        await page.$eval(row, (r) => r.scrollIntoView({ block: 'center' }));
        await tapWhenSettled(page, row + ' td:not(.col-hidden)', { minHeight: 24 });
        await page.waitForSelector(keyOf(A) + ' [data-node-badges]:not([hidden]) .node-badge', { timeout: 20000 });
        await page.waitForTimeout(300);
        const tops = await page.evaluate(() => window.__keyTops1792);
        assert.ok(tops.length, 'the card was drawn');
        assert.ok(tops[0].badges, 'the badges are in at the first drawing');
        const moved = Math.max(...tops.map((t) => Math.abs(t.top - tops[0].top)));
        console.log('     from the list, ' + theme + ': key moved ' + moved.toFixed(0) + ' px over ' + tops.length + ' changes');
        assert.ok(moved <= 1, 'no shift from the badges: ' + JSON.stringify(tops));
        assert.strictEqual(badgeReqs.length, 1, 'one badge request');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  for (const theme of ['light', 'dark']) {
    await step('1280x800 ' + theme + ': the side pane shows the badges right under the name', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, theme });
      try {
        await page.goto(BASE + '/#/nodes?node=' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodesRight [data-node-badges]:not([hidden]) .node-badge', { timeout: 20000 });
        const b = await page.evaluate(() => {
          const r = (s) => document.querySelector('#nodesRight ' + s).getBoundingClientRect();
          return { name: r('.node-detail-name').bottom, badges: r('[data-node-badges]').top, badgesEnd: r('[data-node-badges]').bottom, role: r('.node-detail-role').top };
        });
        assert.ok(b.name <= b.badges + 1 && b.badges - b.name <= 12, 'badges right under the name: ' + JSON.stringify(b));
        assert.ok(b.badgesEnd <= b.role + 1, 'the role chips after the badges: ' + JSON.stringify(b));
        await shot(page, 'side-pane-' + theme);
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  await step('900x700 light: the slide-over puts the badges first, under its title (the name)', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 900, height: 700 }, theme: 'light' });
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      const row = '#nodesBody tr[data-key="' + repeaters[0].public_key + '"]';
      await page.waitForSelector(row, { timeout: 20000 });
      await page.click(row + ' td:not(.col-hidden)');
      await page.waitForSelector('.slide-over-content [data-node-badges]:not([hidden]) .node-badge', { timeout: 20000 });
      const b = await page.evaluate(() => {
        const so = document.querySelector('.slide-over-content');
        const first = [...so.children].find((c) => c.getClientRects().length);
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        return { firstIsBadges: first && first.hasAttribute('data-node-badges'), title: r('.slide-over-title').bottom, badges: r('.slide-over-content [data-node-badges]').top, dl: r('.slide-over-content dl').top };
      });
      assert.ok(b.firstIsBadges, 'the badges are the first thing in the body: ' + JSON.stringify(b));
      assert.ok(b.title <= b.badges && b.badges < b.dl, JSON.stringify(b));
      await shot(page, 'slide-over-light');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
