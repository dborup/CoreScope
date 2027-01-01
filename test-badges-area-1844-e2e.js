#!/usr/bin/env node
/* #1844 — E2E: Tools › Badges on the exact area, and the Tools card.
 *
 * GET /api/analytics/node-badges is answered by a hand-made fixture in the
 * server's shape (page.route) for five real repeaters of the fixture
 * server, plus one pubkey that is not in the node list (hidden). One
 * repeater is the main hub in Aabenraa and a key relay in Vejle, so
 * "Main hub" in Vejle must not show it. Everything else is the real server.
 *
 * Covered:
 *   1. at 1280x800 (mouse) and 375x560 (touch, real taps), light and dark,
 *      from a cold start on Analytics › Areas (DAGI) for Vejle: the link
 *      "Badges in this area" is #/tools/badges?area=kommune:0630; the page
 *      shows only the repeaters with a badge in Vejle, the line
 *      "Area: Vejle" and its 44 px remove button with a name for screen
 *      readers, the kind counts for Vejle, "Main hub" only the hub of Vejle,
 *      the tab title "Badges"; contrast, 44 px targets, no sideways scroll;
 *      Back returns to the Areas tab, the site's DAGI filter unchanged;
 *   2. the remove button: the area leaves the address (kind and search
 *      stay), every area's badges and counts again, focus on the pressed
 *      kind filter (a phone's keyboard stays shut), no request;
 *   3. the keyboard: Tab reaches the remove button with a visible focus
 *      frame, Enter removes the area; an area without badges: the
 *      sentence and "Show all areas" by keyboard;
 *   4. an area without badges from the Areas tab (375x560 dark, taps): its
 *      name, the sentence, "Show all areas";
 *   5. strict parsing: an unknown param or a malformed code is no area,
 *      and leaves the address at the next write; a links badge by its far
 *      side (area=dkregion:1082);
 *   6. the site's DAGI filter (kommune 0101 saved) and AreaFilter are
 *      neither read nor changed: the page shows Vejle's badges, its
 *      address gets no DAGI param, and after leaving the filter and its
 *      storage are as before; the page without area= shows every card;
 *   7. no new API calls: the same requests with and without area=, and a
 *      bare Tools page asks for no badges;
 *   8. the Tools card: shown when the config says badges are on, hidden in
 *      the HTML until the config answers, hidden when it says off (and the
 *      direct link says "Badges are switched off on this server."), shown
 *      when the config could not be read, and when the badge answer is an
 *      error or empty (never asked for on the Tools page).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-badges-area-1844-e2e.js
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
const HIDDEN = 'f'.repeat(64);
const DAGI_KEY = 'meshcore-dagi-filter';

const area = (layer, param, code, name) => ({ layer, param, code, name });
const SYD = area('region', 'dkregion', '1083', 'Region Syddanmark');
const MID = { code: '1082', name: 'Region Midtjylland' };
const VEJLE = area('kommune', 'kommune', '0630', 'Vejle');
const AABENRAA = area('kommune', 'kommune', '0580', 'Aabenraa');
const AERO = area('kommune', 'kommune', '0492', 'Ærø');

function fixture(keys) {
  const [a, b, c, d, e] = keys;
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    rules: { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 },
    nodes: [
      { pubkey: a, badges: [{ kind: 'links', area: SYD, other: MID, share: 0.85, packets: 912, hours: 168 }, { kind: 'busiest', area: VEJLE, passedOn: 3838 }] },
      // The main hub in Aabenraa and a key relay in Vejle.
      { pubkey: b, badges: [{ kind: 'hub', area: AABENRAA, score: 0.2 }, { kind: 'busiest', area: VEJLE, passedOn: 900 }] },
      { pubkey: c, badges: [{ kind: 'hub', area: VEJLE, score: 0.3 }, { kind: 'depends', area: VEJLE, cutOff: 4 }] },
      { pubkey: d, badges: [{ kind: 'depends', area: AERO, cutOff: 3 }] },
      { pubkey: e, badges: [{ kind: 'busiest', area: AABENRAA, passedOn: 120 }] },
      { pubkey: HIDDEN, badges: [{ kind: 'hub', area: VEJLE, score: 0.5 }] },
    ],
  };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 20).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1844 Tools › Badges, exact area and Tools card E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name &&
    !/vejle|aabenraa|ærø|syddanmark|midtjylland|københavn|hub/i.test(n.name));
  assert.ok(repeaters.length >= 5, 'the fixture has at least 5 named repeaters, got ' + repeaters.length);
  const five = repeaters.slice(0, 5);
  const keys = five.map((n) => n.public_key.toLowerCase());
  const nameOf = {};
  five.forEach((n) => { nameOf[n.public_key.toLowerCase()] = n.name; });
  const FIX = fixture(keys);
  const [A, B, C, D, E] = keys;
  const prizes = (k) => FIX.nodes.find((n) => n.pubkey === k).badges.filter((b) => b.kind !== 'depends').length;
  const ORDER = keys.slice().sort((x, y) => (prizes(y) - prizes(x)) || nameOf[x].localeCompare(nameOf[y], 'da', { sensitivity: 'base' }) || (x < y ? -1 : 1));
  const inOrder = (ks) => ORDER.filter((k) => ks.includes(k));
  const ALL_COUNTS = 'all 5, links 1, hub 2, busiest 3, depends 2';
  const VEJLE_COUNTS = 'all 3, links 0, hub 1, busiest 2, depends 1';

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
          if (args.dagi) localStorage.setItem(args.dagiKey, JSON.stringify(args.dagi));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', args.theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme || 'light', dagi: o.dagi || null, dagiKey: DAGI_KEY });
    const page = await ctx.newPage();
    const errors = [], badgeReqs = [], api = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/')) api.push(u.pathname + u.search); });
    await page.route((u) => u.pathname === '/api/analytics/node-badges', async (route) => {
      badgeReqs.push(Date.now());
      const reply = o.reply ? o.reply(badgeReqs.length) : { status: 200, body: FIX };
      route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
    });
    if (o.config) {
      await page.route((u) => u.pathname === '/api/config/client', async (route) => {
        if (o.config === 'abort') return route.abort('failed');
        if (o.config === 'error') return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' });
        const r = await route.fetch();
        const body = await r.json();
        if (o.config.until) await o.config.until; // held by the test, not by a clock
        if (o.config.nodeBadges != null) body.nodeBadges = o.config.nodeBadges;
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
    }
    const tap = (sel) => (touch ? tapWhenSettled(page, sel) : page.click(sel));
    return { ctx, page, errors, badgeReqs, api, tap };
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    const file = path.join(SHOT_DIR, name + '.png');
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
    await page.screenshot({ path: file, fullPage: false });
    console.log('     screenshot ' + file);
  }
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  const shownKeys = (page) => page.$$eval('.badges-card:not([hidden])', (c) => c.map((x) => x.dataset.pubkey));
  const live = (page) => page.locator('.badges-live').textContent();
  const countsOf = (page) => page.$$eval('.badges-filter', (b) => b.map((x) => x.dataset.kind + ' ' + x.querySelector('.badges-filter-count').textContent).join(', '));
  const hash = (page) => page.evaluate(() => location.hash);
  const dagiState = (page) => page.evaluate((k) => ({
    stored: localStorage.getItem(k),
    selected: window.DagiFilter && window.DagiFilter.getSelected ? window.DagiFilter.getSelected() : 'n/a',
    area: window.AreaFilter && window.AreaFilter.getSelected ? window.AreaFilter.getSelected() : 'n/a',
  }), DAGI_KEY);
  const box = (page, sel) => page.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height }; });
  const textContrast = (page, sel) => page.evaluate((s) => {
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
    const fg = rgba(getComputedStyle(el).color);
    const lum = (c) => ['r', 'g', 'b'].map((k) => { const v = c[k] / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [l1, l2] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  }, sel);
  const smallTargets = (page) => page.$$eval('.badges-page a, .badges-page button, .badges-page input, .badges-page summary', (els) =>
    els.filter((e) => e.offsetParent !== null && e.getBoundingClientRect().height < 43.5 && !e.closest('.badges-card-name'))
      .map((e) => e.className + ' ' + e.textContent.slice(0, 30) + ' ' + e.getBoundingClientRect().height));

  // 1. From the Areas tab to the page and back, every size and theme.
  for (const size of [{ name: '1280x800', viewport: { width: 1280, height: 800 } }, { name: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    for (const theme of ['light', 'dark']) {
      const tag = size.name + ' ' + theme;
      await step(tag + ': Areas tab → Badges in Vejle (only Vejle\'s badges decide) → Back; the DAGI filter unchanged', async () => {
        const { ctx, page, errors, badgeReqs, tap } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        try {
          await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0630', { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.analytics-dagi-badges-link', { timeout: 20000 });
          assert.strictEqual(await page.locator('.analytics-dagi-badges-link').getAttribute('href'), '#/tools/badges?area=kommune:0630');
          const before = await dagiState(page);
          // #2069: the Areas link filters its page and is not saved.
          assert.strictEqual(before.selected && before.selected.code, '0630', 'the Areas link set the site filter');
          assert.strictEqual(before.stored, null, 'the Areas link was saved');
          await tap('.analytics-dagi-badges-link');
          await page.waitForFunction(() => location.hash === '#/tools/badges?area=kommune:0630', null, { timeout: 5000 });
          await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
          assert.match(await page.title(), /^Badges · /, 'the tab title (#1843)');

          assert.deepStrictEqual(await shownKeys(page), inOrder([A, B, C]), 'the repeaters with a badge in Vejle');
          assert.strictEqual(await page.locator('[data-pubkey="' + HIDDEN + '"]').count(), 0);
          assert.strictEqual(await countsOf(page), VEJLE_COUNTS, 'the counts follow the area');
          assert.strictEqual(await live(page), '3 of 5 repeaters shown.');
          assert.ok(await page.locator('.badges-area').isVisible());
          assert.strictEqual(await page.locator('.badges-area-text').textContent(), 'Area: Vejle');
          const clear = page.locator('.badges-area-clear');
          assert.strictEqual(await clear.getAttribute('aria-label'), 'Remove the area Vejle: show all areas');
          assert.strictEqual(await clear.evaluate((b) => b.tagName + ' ' + b.type), 'BUTTON button');
          const cb = await box(page, '.badges-area-clear');
          assert.ok(cb.w >= 44 && cb.h >= 44, 'the remove button is 44 px: ' + JSON.stringify(cb));
          assert.ok(await textContrast(page, '.badges-area-text') >= 4.5, 'the area line contrast');
          assert.ok(await textContrast(page, '.badges-area-clear') >= 4.5, 'the remove button contrast');
          assert.deepStrictEqual(await smallTargets(page), [], '44 px targets');
          assert.ok(await noSideways(page), 'no sideways scroll');
          await shot(page, 'badges-area-vejle-' + size.name + '-' + theme);

          // "Main hub" in Vejle: only Vejle's hub, not the hub of Aabenraa
          // that is a key relay in Vejle.
          await tap('.badges-filter[data-kind="hub"]');
          assert.deepStrictEqual(await shownKeys(page), [C]);
          assert.strictEqual(await hash(page), '#/tools/badges?area=kommune:0630&kind=hub');
          await tap('.badges-filter[data-kind="busiest"]');
          assert.deepStrictEqual(await shownKeys(page), inOrder([A, B]));
          await tap('.badges-filter[data-kind="links"]');
          assert.deepStrictEqual(await shownKeys(page), [], 'the links badge is between regions, not in Vejle');
          assert.ok(await page.locator('.badges-none').isVisible());
          await tap('.badges-filter[data-kind="all"]');
          // The search on top, on the whole card (any area name).
          if (size.touch) await tap('#badges-search'); else await page.click('#badges-search');
          await page.keyboard.type('aabenraa');
          await page.waitForFunction(() => location.hash.includes('q='), null, { timeout: 3000 });
          assert.deepStrictEqual(await shownKeys(page), [B]);
          assert.strictEqual(await hash(page), '#/tools/badges?area=kommune:0630&q=aabenraa');
          assert.strictEqual(await countsOf(page), VEJLE_COUNTS, 'the counts are not the search\'s');
          await page.fill('#badges-search', '');
          assert.deepStrictEqual(await shownKeys(page), inOrder([A, B, C]));

          // Back to the Areas tab; the site's DAGI filter as it was.
          await page.goBack({ waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => location.hash.indexOf('#/analytics?tab=dagi-areas') === 0, null, { timeout: 5000 });
          await page.waitForSelector('.analytics-dagi-badges-link', { timeout: 20000 });
          assert.deepStrictEqual(await dagiState(page), before, 'the DAGI filter, its storage and AreaFilter unchanged');
          assert.strictEqual(badgeReqs.length, 1, 'one badge request');
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }
  }

  const PHONE = { viewport: { width: 375, height: 560 }, touch: true, theme: 'light' };
  const DESK = { viewport: { width: 1280, height: 800 }, theme: 'light' };

  // 2. The remove button.
  await step('375x560: the remove button drops the area (kind and search stay), counts for all, focus on the pressed filter, no request', async () => {
    const { ctx, page, errors, api, tap } = await newCtx(PHONE);
    try {
      await page.goto(BASE + '/#/tools/badges?area=kommune:0630&kind=busiest', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      assert.deepStrictEqual(await shownKeys(page), inOrder([A, B]));
      await page.waitForTimeout(500);
      const n = api.length;
      await tap('.badges-area-clear');
      await page.waitForFunction(() => location.hash === '#/tools/badges?kind=busiest', null, { timeout: 3000 });
      assert.ok(!(await page.locator('.badges-area').isVisible()), 'the area line leaves');
      assert.deepStrictEqual(await shownKeys(page), inOrder([A, B, E]), 'key relays in every area');
      assert.strictEqual(await countsOf(page), ALL_COUNTS);
      assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.dataset.kind), 'busiest', 'focus on the pressed filter (no phone keyboard)');
      await page.waitForTimeout(300);
      assert.deepStrictEqual(api.slice(n), [], 'no request');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // 3. The keyboard.
  await step('1280x800 keyboard: Tab reaches the remove button (focus frame), Enter removes the area; "Show all areas" by keyboard', async () => {
    const { ctx, page, errors } = await newCtx(DESK);
    try {
      await page.goto(BASE + '/#/tools/badges?area=kommune:0630', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      await page.focus('#badges-search');
      await page.keyboard.press('Tab');
      assert.strictEqual(await page.evaluate(() => document.activeElement.className), 'badges-area-clear', 'the next stop after the search');
      const outline = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
      assert.notStrictEqual(outline, 'none', 'a visible focus frame');
      await shot(page, 'badges-area-keyboard-1280x800');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => location.hash === '#/tools/badges', null, { timeout: 3000 });
      assert.deepStrictEqual(await shownKeys(page), ORDER);
      assert.strictEqual(await page.evaluate(() => document.activeElement.dataset.kind), 'all', 'focus on the pressed filter');

      await page.goto(BASE + '/#/tools/badges?area=kommune:0101', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-area-all', { state: 'visible', timeout: 15000 });
      await page.focus('#badges-search');
      await page.keyboard.press('Tab');
      assert.strictEqual(await page.evaluate(() => document.activeElement.className), 'badges-area-clear');
      await page.keyboard.press('Tab');
      assert.strictEqual(await page.evaluate(() => document.activeElement.textContent), 'Show all areas');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => location.hash === '#/tools/badges', null, { timeout: 3000 });
      assert.deepStrictEqual(await shownKeys(page), ORDER);
      assert.strictEqual(await page.evaluate(() => document.activeElement.dataset.kind), 'all', 'focus on the pressed filter');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // 4. An area without badges, from the Areas tab.
  await step('375x560 dark: an area without badges (København) says so and offers Show all areas', async () => {
    const { ctx, page, errors, tap } = await newCtx(Object.assign({}, PHONE, { theme: 'dark' }));
    try {
      await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0101', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.analytics-dagi-badges-link', { timeout: 20000 });
      const name = await page.evaluate(() => window.DagiFilter.entryFor({ param: 'kommune', code: '0101' }).name);
      await tap('.analytics-dagi-badges-link');
      await page.waitForFunction(() => location.hash === '#/tools/badges?area=kommune:0101', null, { timeout: 5000 });
      await page.waitForSelector('.badges-area-all', { state: 'visible', timeout: 15000 });
      assert.strictEqual(await page.locator('.badges-area-text').textContent(), 'Area: ' + name, 'a name the client already has');
      assert.strictEqual(await page.locator('.badges-area-none .badges-message').textContent(), 'No repeater holds a badge in ' + name + '.');
      assert.deepStrictEqual(await shownKeys(page), []);
      assert.ok(!(await page.locator('.badges-none').isVisible()), 'one sentence, not two');
      assert.strictEqual(await countsOf(page), 'all 0, links 0, hub 0, busiest 0, depends 0');
      assert.deepStrictEqual(await smallTargets(page), []);
      assert.ok(await textContrast(page, '.badges-area-none .badges-message') >= 4.5);
      const btnRatio = await textContrast(page, '.badges-area-all');
      assert.ok(btnRatio >= 4.5, 'Show all areas contrast ' + btnRatio.toFixed(2));
      assert.ok(await noSideways(page));
      await shot(page, 'badges-area-empty-375x560-dark');
      await tap('.badges-area-all');
      await page.waitForFunction(() => location.hash === '#/tools/badges', null, { timeout: 3000 });
      assert.deepStrictEqual(await shownKeys(page), ORDER);
      assert.ok(!(await page.locator('.badges-area-none').isVisible()));
      assert.strictEqual(await page.evaluate(() => document.activeElement.dataset.kind), 'all', 'focus on the pressed filter');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // 5. Strict parsing; a links badge by its far side.
  await step('375x560: an unknown param or a malformed code is no area and leaves at the next write; area=dkregion:1082 finds the far side', async () => {
    const { ctx, page, errors, tap } = await newCtx(PHONE);
    try {
      for (const bad of ['area=postnr:7100', 'area=kommune:06a0', 'area=region:1083']) {
        await page.goto(BASE + '/#/tools/badges?' + bad + '&kind=hub', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
        assert.ok(!(await page.locator('.badges-area').isVisible()), bad + ': no area line');
        assert.deepStrictEqual(await shownKeys(page), inOrder([B, C]), bad + ': every hub');
        assert.strictEqual(await countsOf(page), ALL_COUNTS);
        assert.strictEqual(await hash(page), '#/tools/badges?' + bad + '&kind=hub', 'not rewritten on load');
        await tap('.badges-filter[data-kind="all"]');
        assert.strictEqual(await hash(page), '#/tools/badges', bad + ': dropped at the next write');
      }
      await page.goto(BASE + '/#/tools/badges?area=dkregion:1082', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      assert.deepStrictEqual(await shownKeys(page), [A]);
      assert.strictEqual(await page.locator('.badges-area-text').textContent(), 'Area: Region Midtjylland', 'the name from the badge answer');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // 6. The site's DAGI filter is never read or changed.
  await step('375x560: a saved DAGI kommune (0101) neither changes the page nor is changed by it; AreaFilter unchanged', async () => {
    const saved = { param: 'kommune', code: '0101' };
    const { ctx, page, errors, tap } = await newCtx(Object.assign({}, PHONE, { dagi: saved }));
    try {
      await page.goto(BASE + '/#/tools/badges?area=kommune:0630', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      const before = await dagiState(page);
      assert.deepStrictEqual(JSON.parse(before.stored), saved);
      assert.deepStrictEqual(before.selected, saved, 'the site filter holds its own choice');
      assert.deepStrictEqual(await shownKeys(page), inOrder([A, B, C]), 'the page shows Vejle, not the filter\'s kommune');
      assert.strictEqual(await page.locator('.badges-area-text').textContent(), 'Area: Vejle');
      await tap('.badges-filter[data-kind="hub"]');
      await tap('.badges-area-clear');
      await page.waitForTimeout(300);
      assert.strictEqual(await hash(page), '#/tools/badges?kind=hub', 'no DAGI param in the page\'s address');
      assert.deepStrictEqual(await dagiState(page), before, 'removing the page\'s area leaves the filter alone');
      // Without area= the page shows every area, whatever the filter says.
      await tap('.badges-filter[data-kind="all"]');
      assert.deepStrictEqual(await shownKeys(page), ORDER);
      // Leave: the filter as it was, its storage too, and the next page's
      // address has no area=.
      await page.goto(BASE + '/#/tools/badges?area=kommune:0630', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      await page.evaluate(() => { location.hash = '#/nodes'; });
      await page.waitForFunction(() => location.hash.indexOf('#/nodes') === 0, null, { timeout: 5000 });
      await page.waitForTimeout(500);
      assert.ok(!/[?&]area=/.test(await hash(page)), 'no area= on the next page');
      assert.deepStrictEqual(await dagiState(page), before, 'after leaving: the filter, its storage and AreaFilter unchanged');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // The same with the DAGI list already loaded: only then could a call into
  // the site's filter take effect.
  await step('1280x800: from Areas on 0101 to area=kommune:0630: the loaded site filter and its storage keep 0101', async () => {
    const saved = { param: 'kommune', code: '0101' };
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, dagi: saved });
    try {
      await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0101', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window.DagiFilter && window.DagiFilter.entryFor && window.DagiFilter.entryFor({ param: 'kommune', code: '0630' })), null, { timeout: 15000 });
      const before = await dagiState(page);
      assert.deepStrictEqual(before.selected, saved);
      await page.evaluate(() => { location.hash = '#/tools/badges?area=kommune:0630'; });
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      assert.deepStrictEqual(await shownKeys(page), inOrder([A, B, C]));
      assert.deepStrictEqual(await dagiState(page), before, 'opening the page');
      assert.strictEqual(await hash(page), '#/tools/badges?area=kommune:0630');
      await page.click('.badges-area-clear');
      assert.deepStrictEqual(await dagiState(page), before, 'removing the area');
      await page.evaluate(() => { location.hash = '#/analytics?tab=dagi-areas'; });
      await page.waitForFunction(() => /dagi-areas/.test(location.hash) && !document.querySelector('.badges-area'), null, { timeout: 15000 });
      await page.waitForTimeout(500);
      assert.ok(!/0630/.test(await hash(page)), 'the page\'s area is not in the next address: ' + await hash(page));
      assert.deepStrictEqual(await dagiState(page), before, 'after leaving');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  // 7. No new API calls.
  await step('375x560: the same API requests with and without area=; a bare Tools page asks for no badges', async () => {
    const run = async (h) => {
      const { ctx, page, api, errors } = await newCtx(PHONE);
      try {
        await page.goto(BASE + '/#/tools/badges' + h, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
        await page.waitForLoadState('networkidle').catch(() => {});
        await page.waitForTimeout(500);
        assert.deepStrictEqual(errors, []);
        return api.map((u) => u.split('?')[0]).sort();
      } finally { await ctx.close(); }
    };
    const plain = await run('');
    const exact = await run('?area=kommune:0630');
    assert.deepStrictEqual(exact, plain, 'the requests are the same');
    assert.strictEqual(exact.filter((p) => p === '/api/analytics/node-badges').length, 1);
    assert.ok(!exact.some((p) => /dagi/.test(p)), 'no DAGI request for the area: ' + exact.join(' '));
  });

  // 8. The Tools card.
  async function toolsCard(o) {
    const { ctx, page, errors, badgeReqs } = await newCtx(Object.assign({}, PHONE, o));
    try {
      await page.goto(BASE + '/#/tools', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('a.tools-card[href="#/ping-scores"]', { state: 'visible', timeout: 15000 });
      const early = await page.locator('[data-testid="tools-badges-card"]').evaluate((c) => c.hidden);
      if (o.release) o.release(); // the config answers only now
      await page.evaluate(() => Promise.resolve(window.MeshConfigReady));
      await page.waitForTimeout(200);
      const shown = await page.locator('[data-testid="tools-badges-card"]').isVisible();
      return { ctx, page, errors, badgeReqs, early, shown };
    } catch (e) { await ctx.close(); throw e; }
  }
  await step('375x560: the Tools card shows when the config says badges are on, and is hidden in the HTML until it answers', async () => {
    let release;
    const until = new Promise((res) => { release = res; });
    const r = await toolsCard({ config: { until }, release });
    try {
      assert.strictEqual(r.early, true, 'hidden until the config answers');
      assert.strictEqual(r.shown, true);
      assert.strictEqual(r.badgeReqs.length, 0, 'no badge request to draw the Tools page');
      assert.deepStrictEqual(r.errors, []);
    } finally { await r.ctx.close(); }
  });
  await step('375x560: badges off in the config: no Tools card; the direct link says so', async () => {
    const r = await toolsCard({ config: { nodeBadges: false } });
    try {
      assert.strictEqual(r.shown, false);
      assert.strictEqual(await r.page.locator('[data-testid="tools-badges-card"]').count(), 1, 'kept hidden, as Node Owners');
      assert.ok(await r.page.locator('a.tools-card[href="#/ping-scores"]').isVisible(), 'the rest of Fun stays');
      await r.page.evaluate(() => { location.hash = '#/tools/badges'; });
      await r.page.waitForSelector('.badges-message', { timeout: 15000 });
      assert.strictEqual(await r.page.locator('.badges-message').textContent(), 'Badges are switched off on this server.');
      assert.strictEqual(r.badgeReqs.length, 0);
      assert.deepStrictEqual(r.errors, []);
    } finally { await r.ctx.close(); }
  });
  for (const config of ['abort', 'error']) {
    await step('375x560: a config that could not be read (' + config + ') does not hide the Tools card', async () => {
      const r = await toolsCard({ config });
      try {
        assert.strictEqual(r.shown, true);
        assert.strictEqual(r.badgeReqs.length, 0);
        await r.page.evaluate(() => { location.hash = '#/tools/badges'; });
        await r.page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      } finally { await r.ctx.close(); }
    });
  }
  for (const c of [
    { name: 'a failed badge answer (500)', reply: () => ({ status: 500, body: { error: 'boom' } }) },
    { name: 'an empty badge answer', reply: () => ({ status: 200, body: { rules: FIX.rules, nodes: [] } }) },
  ]) {
    await step('375x560: ' + c.name + ' does not hide the Tools card, also after visiting the page', async () => {
      const { ctx, page, errors, badgeReqs, tap } = await newCtx(Object.assign({}, PHONE, { reply: c.reply }));
      try {
        await page.goto(BASE + '/#/tools/badges', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-message', { timeout: 15000 });
        assert.strictEqual(badgeReqs.length, 1);
        await page.evaluate(() => { location.hash = '#/tools'; });
        await page.waitForSelector('[data-testid="tools-badges-card"]', { state: 'visible', timeout: 15000 });
        await tap('[data-testid="tools-badges-card"]');
        await page.waitForFunction(() => location.hash === '#/tools/badges', null, { timeout: 5000 });
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
