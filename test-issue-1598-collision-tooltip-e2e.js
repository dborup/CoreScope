#!/usr/bin/env node
/**
 * #1598 — Hash Issues follow-ups from the delta review of #1579.
 *
 * Stubbed /api/analytics/hash-collisions. From a cold start on Home, through
 * the navigation (More › Analytics on a phone, with real taps), to the Hash
 * Issues tab, at 1280x800 (click) and 375x560 (touch):
 *
 *  1. A tapped 1- or 2-byte matrix cell: the tooltip next to the cell, the
 *     text a phone user sees (#hashDetail sits below the matrix, off-screen
 *     at 375x560), names each repeater with its own path size, and is on
 *     screen.
 *  2. A redraw of the same byte size whose new data has 25 rows or fewer
 *     drops "Show all": the focus moves to the list, not to <body>, and the
 *     list is on screen (the shorter list can pull the page up).
 *  3. A distance like "13333 km" stays on one line and does not overflow.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1598-collision-tooltip-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [
  { label: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, mobile: false },
  { label: '375x560', opts: { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true }, mobile: true },
];

const n = (pk, hs, name) => ({ public_key: pk.padEnd(64, '0'), name, role: 'repeater', hash_size: hs, lat: 55.6, lon: 12.5 });
function rows1(count) {
  return Array.from({ length: count }, (_, i) => {
    const p = i.toString(16).toUpperCase().padStart(2, '0');
    return { prefix: p, byte_size: 1, appearances: 2, classification: 'distant', with_coords: 2,
      max_dist_km: i === 0 ? 13333 : 333,
      nodes: [n(p.toLowerCase() + 'a1', i === 3 ? 2 : 1, 'Rooftop ' + p), n(p.toLowerCase() + 'b2', 1, 'Mast ' + p)] };
  });
}
function fixture() {
  const rows = rows1(30);
  const cells1 = {};
  for (const r of rows) cells1[r.prefix] = r.nodes;
  const ab = [n('ab12a1', 2, 'Two Byte Repeater'), n('ab12b2', 3, 'Three Byte Repeater'), n('ab34c3', 3, 'Lone Three Byte')];
  return { inconsistent_nodes: [], by_size: {
    1: { stats: { total_nodes: 64, using_this_size: 40, unique_prefixes: 30, collision_count: 30 }, one_byte_cells: cells1, collisions: rows },
    2: { stats: { total_nodes: 64, using_this_size: 3, unique_prefixes: 2, collision_count: 1 },
      two_byte_cells: { AB: { group_nodes: ab, max_collision: 2, collision_count: 1, two_byte_map: { AB12: ab.slice(0, 2), AB34: ab.slice(2) } } },
      collisions: [{ prefix: 'AB12', byte_size: 2, appearances: 2, nodes: ab.slice(0, 2), classification: 'local', max_dist_km: 0.1, with_coords: 2 }] },
    3: { stats: { total_nodes: 64, using_this_size: 2, unique_prefixes: 2, collision_count: 0 }, collisions: [] },
  } };
}

async function newPage(browser, vp) {
  const ctx = await browser.newContext(vp.opts);
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await ctx.route('**/api/analytics/hash-collisions*', route => route.fulfill({ json: fixture() }));
  await ctx.addInitScript(() => {
    try { localStorage.setItem('meshcore-theme', 'light'); } catch (_) {}
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors };
}

const tap = (vp, loc) => vp.mobile ? loc.tap() : loc.click();

// Cold start on Home, then the navigation a user takes, to the 1-byte view.
async function openHashIssues(page, vp) {
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  if (vp.mobile) {
    await tap(vp, page.locator('[data-bottom-nav-tab="more"]'));
    await tap(vp, page.locator('[data-bottom-nav-more-route="analytics"]'));
  } else {
    // At 1280 px Analytics may sit in the More menu of the top bar.
    await page.waitForSelector('#navMoreBtn');
    const link = page.locator('.nav-links a[data-route="analytics"]');
    if (await link.isVisible()) await tap(vp, link);
    else { await tap(vp, page.locator('#navMoreBtn')); await tap(vp, page.locator('#navMoreMenu a[href="#/analytics"]')); }
  }
  const tab = page.locator('.tab-btn[data-tab="collisions"]');
  await tab.scrollIntoViewIfNeeded();
  await tap(vp, tab);
  await page.waitForFunction(() => window.__themeRefreshes > 0);
  await page.waitForFunction(() => document.querySelector('#collisionList tbody tr') && document.querySelector('#hashMatrix td.hash-cell'));
  const one = page.locator('.hash-byte-btn[data-bytes="1"]');
  if ((await one.getAttribute('class')).indexOf('active') < 0) {
    await tap(vp, one);
    await page.waitForFunction(() => document.querySelector('.hash-byte-btn.active')?.dataset.bytes === '1');
  }
}

async function tipAfterTap(page, vp, hex) {
  const cell = page.locator(`#hashMatrix td.hash-cell[data-hex="${hex}"]`);
  await cell.scrollIntoViewIfNeeded();
  await tap(vp, cell);
  await page.waitForFunction(h => (document.getElementById('hashDetail')?.textContent || '').includes('0x' + h), hex);
  return page.evaluate(() => {
    const tip = document.querySelector('.hash-matrix-tooltip');
    const r = tip.getBoundingClientRect();
    const det = document.getElementById('hashDetail').getBoundingClientRect();
    return {
      shown: getComputedStyle(tip).display !== 'none',
      onScreen: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && r.height > 0,
      detailTop: Math.round(det.top), vh: innerHeight,
      lines: [...tip.querySelectorAll('.hash-matrix-tooltip-nodes > div')].map(d => d.textContent),
    };
  });
}

// 1. The tooltip after a tap names each repeater with its own size.
async function tooltip(browser, vp) {
  const { ctx, page, errors } = await newPage(browser, vp);
  try {
    await openHashIssues(page, vp);
    let t = await tipAfterTap(page, vp, '03');
    console.log(`    1-byte 03: tooltip ${JSON.stringify(t.lines)}, #hashDetail top ${t.detailTop}px of ${t.vh}px`);
    assert(t.shown && t.onScreen, `tooltip not on screen after the tap: ${JSON.stringify(t)}`);
    assert(JSON.stringify(t.lines) === JSON.stringify(['Rooftop 03 (2-byte)', 'Mast 03 (1-byte)']), `1-byte cell 03 tooltip ${JSON.stringify(t.lines)}`);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/1598-${vp.label}-tooltip-1byte.png` });
    await tap(vp, page.locator('.hash-byte-btn[data-bytes="2"]'));
    await page.waitForFunction(() => document.querySelector('.hash-byte-btn.active')?.dataset.bytes === '2');
    t = await tipAfterTap(page, vp, 'AB');
    assert(t.shown && t.onScreen, `tooltip not on screen after the tap: ${JSON.stringify(t)}`);
    assert(JSON.stringify(t.lines) === JSON.stringify(['AB12 — Two Byte Repeater (2-byte), Three Byte Repeater (3-byte)']), `2-byte cell AB tooltip ${JSON.stringify(t.lines)}`);
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

// 2. Show all goes away in a redraw with the focus on it.
async function focusFallback(browser, vp) {
  const { ctx, page, errors } = await newPage(browser, vp);
  try {
    await openHashIssues(page, vp);
    const btn = page.locator('#collisionList .collision-show-all');
    await btn.scrollIntoViewIfNeeded();
    await tap(vp, btn);
    await page.waitForFunction(() => document.querySelectorAll('#collisionList tbody tr').length === 30);
    assert(await btn.evaluate(el => document.activeElement === el), 'focus on Show fewer after the tap');
    // The redraw renderCollisionTab does under a kept state, with new data
    // of 3 rows: the state is read from the page, then the list is drawn.
    const small = rows1(3);
    const r = await page.evaluate(rows => {
      const keep = window._analyticsCollisionListKeep(document);
      window._analyticsRenderCollisionsFromServer({ collisions: rows }, 1, keep);
      const a = document.activeElement;
      const lr = document.getElementById('collisionList').getBoundingClientRect();
      return { keep, active: a.id || a.tagName, tabindex: a.getAttribute('tabindex'), visible: lr.bottom > 0 && lr.top < innerHeight,
        rows: document.querySelectorAll('#collisionList tbody tr').length, button: !!document.querySelector('#collisionList .collision-show-all') };
    }, small);
    assert(r.keep && r.keep.focused && r.keep.expanded, `kept state ${JSON.stringify(r.keep)}`);
    assert(r.rows === 3 && !r.button, `3 rows and no Show all: ${JSON.stringify(r)}`);
    assert(r.active === 'collisionList', `focus fell to ${r.active}, want the list`);
    assert(r.tabindex === '-1', 'the list takes focus from script only');
    assert(r.visible, 'the focused list is off-screen');
    // Keyboard: Tab from the list goes on into the page, not back to the top.
    await page.keyboard.press('Tab');
    const next = await page.evaluate(() => document.getElementById('collisionList').contains(document.activeElement) || document.getElementById('collisionList').compareDocumentPosition(document.activeElement) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert(next, 'Tab from the list went back before it');
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

// 3. "13333 km" on one line.
async function distance(browser, vp) {
  const { ctx, page, errors } = await newPage(browser, vp);
  try {
    await openHashIssues(page, vp);
    const d = await page.$eval('#collisionList tbody tr:first-child td.collision-dist', td => {
      const rg = document.createRange(); rg.selectNodeContents(td);
      return { text: td.textContent.trim(), lines: rg.getClientRects().length, sw: td.scrollWidth, cw: td.clientWidth };
    });
    console.log(`    ${JSON.stringify(d)}`);
    assert(d.text === '13333 km', `distance text ${d.text}`);
    assert(d.lines === 1, `"${d.text}" takes ${d.lines} lines`);
    assert(d.sw <= d.cw, `"${d.text}" overflows its cell: ${d.sw} > ${d.cw}`);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert(sw <= vp.opts.viewport.width + 1, `the page scrolls sideways: ${sw}px`);
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

(async () => {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (requireChromium) {
      console.error('test-issue-1598-collision-tooltip-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1598-collision-tooltip-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  // An idle server pauses its analytics and answers 503 until they are
  // computed again: wait for them, so the first page is not timed on that.
  for (const ep of ['hash-sizes', 'rf', 'topology', 'channels', 'relay-airtime-share']) {
    for (let i = 0; i < 60; i++) {
      const status = await fetch(BASE + '/api/analytics/' + ep).then(r => r.status).catch(() => 0);
      if (status === 200) break;
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  for (const vp of VIEWPORTS) {
    await step(`${vp.label}: a tapped matrix cell's tooltip names each repeater with its own path size, on screen`, () => tooltip(browser, vp));
    await step(`${vp.label}: a redraw that drops "Show all" keeps the focus in the list, on screen`, () => focusFallback(browser, vp));
    await step(`${vp.label}: "13333 km" stays on one line`, () => distance(browser, vp));
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-1598-collision-tooltip-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-1598-collision-tooltip-e2e.js: PASS');
})();
