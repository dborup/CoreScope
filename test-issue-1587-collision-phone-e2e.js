#!/usr/bin/env node
/**
 * #1587 — Hash Issues › Collision Risk on a phone, clearer words, and the
 * contrast of the assessment badges (second review of #1579).
 *
 * Stubbed /api/analytics/hash-collisions: a 1-byte list of 30 rows with
 * long node names and every assessment (Local, Regional, Distant, Unknown),
 * some rows with a repeater set to 2 bytes; a 2-byte matrix whose cells hold
 * repeaters set to 2 and 3 bytes. Light and dark, 1280x800 (click) and
 * 375x560 (touch, real taps):
 *
 *  0. axe: test-a11y-axe-1668.js's own runRoute, rules and viewports
 *     (1200x900, 375x812) on /analytics?tab=collisions with rows of all four
 *     kinds: no violation, colour contrast of the four badges included.
 *  1. Phone: Appearances is left out, the headers are at least 11 px, a
 *     long name takes at most two lines, and the 25 rows fit in fewer phone
 *     screens; the desktop still shows Appearances.
 *  2. The path note says "Clashes only on N-byte paths".
 *  3. A tapped 1- or 2-byte matrix cell tags each repeater with its own
 *     path size, as the list does.
 *  4. A theme change (the toggle in another tab) while "Show all" is open
 *     keeps the list open and the keyboard focus on the button.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1587-collision-phone-e2e.js
 *        (E2E_THEME_DELAY_MS=1500 holds /api/config/theme: a slow server, #2044)
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { waitThemeSettled } = require('./tests/e2e-theme-settled');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const PHONE = { width: 375, height: 560 };
const VIEWPORTS = [
  { label: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, mobile: false },
  { label: '375x560', opts: { viewport: PHONE, isMobile: true, hasTouch: true }, mobile: true },
];
const THEMES = ['light', 'dark'];
const KINDS = ['local', 'regional', 'distant', 'incomplete'];
const NAMES = [
  'Amager Strandpark Lighthouse Relay North',
  'Frederiksberg Hilltop Rooftop Repeater 02',
  'Nordhavn Container Terminal Mast West',
  'Kongens Lyngby Water Tower Solar Node',
];

function fixture() {
  const n = (pk, hs, name, lat) => ({ public_key: pk.padEnd(64, '0'), name, role: 'repeater', hash_size: hs,
    lat: lat == null ? 0 : lat, lon: lat == null ? 0 : 12.5 });
  const rows = Array.from({ length: 30 }, (_, i) => {
    const p = i.toString(16).toUpperCase().padStart(2, '0');
    const kind = KINDS[i % 4];
    const coords = kind !== 'incomplete';
    const nodes = [
      n(p.toLowerCase() + 'a1', i % 3 === 0 ? 2 : 1, NAMES[i % 4] + ' ' + i, coords ? 55.6 : null),
      n(p.toLowerCase() + 'b2', 1, NAMES[(i + 1) % 4] + ' ' + i, coords ? 55.6 + (kind === 'local' ? 0.01 : kind === 'regional' ? 0.9 : 3) : null),
    ];
    return { prefix: p, byte_size: 1, appearances: 2, nodes, classification: kind,
      max_dist_km: kind === 'local' ? 1.1 : kind === 'regional' ? 100 : kind === 'distant' ? 333 : 0, with_coords: coords ? 2 : 0 };
  });
  const cells1 = {};
  for (const r of rows) cells1[r.prefix] = r.nodes;
  const ab = [n('ab12a1', 2, 'Two Byte Repeater', 55.6), n('ab12b2', 3, 'Three Byte Repeater', 55.6), n('ab34c3', 3, 'Lone Three Byte', 55.6)];
  const cd = [n('cd56a1', 2, 'Quiet Two', 55.6), n('cd78b2', 3, 'Quiet Three', 55.6)];
  return { inconsistent_nodes: [], by_size: {
    1: { stats: { total_nodes: 64, using_this_size: 40, unique_prefixes: 30, collision_count: 30 }, one_byte_cells: cells1, collisions: rows },
    2: { stats: { total_nodes: 64, using_this_size: 3, unique_prefixes: 4, collision_count: 1 },
      two_byte_cells: {
        AB: { group_nodes: ab, max_collision: 2, collision_count: 1, two_byte_map: { AB12: ab.slice(0, 2), AB34: ab.slice(2) } },
        CD: { group_nodes: cd, max_collision: 0, collision_count: 0, two_byte_map: { CD56: cd.slice(0, 1), CD78: cd.slice(1) } },
      },
      collisions: [{ prefix: 'AB12', byte_size: 2, appearances: 2, nodes: ab.slice(0, 2), classification: 'local', max_dist_km: 0.1, with_coords: 2 }] },
    3: { stats: { total_nodes: 64, using_this_size: 2, unique_prefixes: 2, collision_count: 0 }, collisions: [] },
  } };
}

async function newPage(browser, vp, theme, opts) {
  const ctx = await browser.newContext(opts || vp.opts);
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // E2E_THEME_DELAY_MS: a slow server (#2044), the theme settings answer late.
  const lateMs = Number(process.env.E2E_THEME_DELAY_MS) || 0;
  if (lateMs) await ctx.route('**/api/config/theme*', async route => { await new Promise(r => setTimeout(r, lateMs)); await route.continue(); });
  const data = fixture();
  await ctx.route('**/api/analytics/hash-collisions*', route => route.fulfill({ json: data }));
  await ctx.addInitScript(t => {
    try { if (!sessionStorage.getItem('t1587')) { localStorage.setItem('meshcore-theme', t); sessionStorage.setItem('t1587', '1'); } } catch (_) {}
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  }, theme);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors, data };
}

async function openCollisions(page, bytes) {
  await page.goto(BASE + '/#/analytics?tab=collisions&bytes=' + bytes, { waitUntil: 'domcontentloaded' });
  // The theme refreshes rebuild the tab: the boot theme's, and on a slow
  // server the one the server's settings bring (#2044). Wait for the last.
  await waitThemeSettled(page);
  await page.waitForFunction(b => document.querySelector('.hash-byte-btn.active')?.dataset.bytes === String(b)
    && document.querySelector('#collisionList tbody tr'), bytes);
}

const tap = (vp, loc) => vp.mobile ? loc.tap() : loc.click();

// 0. The axe suite's own rules and readiness, with rows of all four kinds,
// in a context like the suite's: its viewport sizes without touch (a touch
// phone shows the first-visit gesture hint, which the suite never meets),
// the MQTT status it stubs and the time window it seeds.
async function axeAllKinds(browser, vp, theme) {
  const suite = require(path.join(__dirname, 'test-a11y-axe-1668.js'));
  const { AxeBuilder } = require('@axe-core/playwright');
  const svp = suite.VIEWPORTS.find(v => v.name === (vp.mobile ? 'mobile' : 'desktop'));
  const { ctx, page, errors } = await newPage(browser, vp, theme, { viewport: { width: svp.w, height: svp.h } });
  try {
    await ctx.route('**/api/mqtt/status', route => route.fulfill({ json: { sources: [], sampleAt: '' } }));
    await ctx.addInitScript(() => { try { localStorage.setItem('meshcore-time-window', '525600'); } catch (_) {} });
    const rules = svp.rules;
    const result = await suite.runRoute(page, '/analytics?tab=collisions', theme, rules, AxeBuilder);
    const v = result.violations.map(x => `${x.id}: ${x.nodes.slice(0, 3).map(nd => nd.target.join(' ') + ' ' + (nd.any[0] && nd.any[0].message || '')).join(' | ')}`);
    assert(!v.length, `${v.length} axe violation(s): ${v.join(' ;; ')}`);
    const kinds = await page.$$eval('#collisionList td .collision-class', els => [...new Set(els.map(e => e.textContent.trim()))].sort());
    assert(JSON.stringify(kinds) === JSON.stringify(['Distant', 'Local', 'Regional', 'Unknown']), `rows of all four kinds on screen, got ${JSON.stringify(kinds)}`);
    // The badge colours are classes on palette variables, not inline styles.
    const inline = await page.$$eval('#collisionList td .collision-class', els => els.filter(e => e.getAttribute('style')).length);
    assert(inline === 0, `${inline} badge(s) still carry an inline style`);
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

// 1 + 2. Layout on a phone, the path note, and a screenshot.
async function layout(browser, vp, theme) {
  const { ctx, page, errors } = await newPage(browser, vp, theme);
  try {
    await openCollisions(page, 1);
    const heads = await page.$$eval('#collisionList thead th', ths => ths.map(th => ({
      text: th.textContent.trim(), shown: !!th.getClientRects().length, px: parseFloat(getComputedStyle(th).fontSize) })));
    const app = heads.find(h => h.text === 'Appearances');
    assert(app, 'the 1-byte table has an Appearances header');
    if (vp.mobile) {
      const nodesW = (await page.locator('#collisionList thead th').last().boundingBox()).width;
      // Each name is an inline link: one client rect per line it takes.
      const lines = await page.$$eval('#collisionList tbody tr td:last-child a', as => as.map(a => a.getClientRects().length));
      const maxLines = Math.max(...lines);
      const rowsH = await page.$eval('#collisionList tbody', tb => tb.getBoundingClientRect().height);
      const screens = rowsH / PHONE.height;
      console.log(`    ${theme}: Colliding Nodes ${Math.round(nodesW)}px wide, longest name ${maxLines} line(s), 25 rows ${Math.round(rowsH)}px = ${screens.toFixed(1)} phone screens, headers ${heads.filter(x => x.shown).map(h => h.px).join('/')} px`);
      assert(!app.shown, 'Appearances is left out at 375 px (it equals the number of names in the row)');
      const cells = await page.$$eval('#collisionList tbody tr:first-child td', tds => tds.filter(td => td.getClientRects().length).length);
      assert(cells === 4, `${cells} visible cells per row, want 4`);
      for (const h of heads.filter(x => x.shown)) assert(h.px >= 11, `header "${h.text}" is ${h.px}px, want at least 11`);
      assert(maxLines <= 2, `a long name takes ${maxLines} lines (column ${Math.round(nodesW)}px), want at most 2`);
      assert(screens <= 5, `25 rows take ${screens.toFixed(1)} phone screens, want at most 5 (12.6 before #1587)`);
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      assert(sw <= PHONE.width + 1, `the page scrolls sideways: ${sw}px`);
    } else {
      assert(app.shown, 'Appearances stays on the desktop');
    }
    // 2. Clearer words: a row with a repeater set to 2 bytes.
    const notes = (await page.locator('#collisionList .collision-path-note').allTextContents()).map(s => s.trim());
    assert(notes.length > 0 && notes.every(s => s === 'Clashes only on 1-byte paths'), `path notes ${JSON.stringify(notes.slice(0, 3))}`);
    assert(!(await page.locator('#collisionList').textContent()).includes('Holds on'), 'the old wording is gone');
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

async function cellTags(page) {
  return (await page.locator('#hashDetail .collision-own-size').allTextContents()).map(s => s.trim().toLowerCase());
}

// 3. A tapped matrix cell tags each repeater with its own size.
async function matrixCells(browser, vp, theme) {
  const { ctx, page, errors } = await newPage(browser, vp, theme);
  try {
    await openCollisions(page, 2);
    const ab = page.locator('#hashMatrix td.hash-cell[data-hex="AB"]');
    await ab.scrollIntoViewIfNeeded();
    await tap(vp, ab);
    await page.waitForFunction(() => (document.getElementById('hashDetail')?.textContent || '').includes('0xAB'));
    let tags = await cellTags(page);
    assert(JSON.stringify(tags) === JSON.stringify(['2-byte', '3-byte', '3-byte']), `2-byte cell AB (collision): tags ${JSON.stringify(tags)}`);
    const cd = page.locator('#hashMatrix td.hash-cell[data-hex="CD"]');
    await tap(vp, cd);
    await page.waitForFunction(() => (document.getElementById('hashDetail')?.textContent || '').includes('0xCD'));
    tags = await cellTags(page);
    assert(JSON.stringify(tags) === JSON.stringify(['2-byte', '3-byte']), `2-byte cell CD (no collision): tags ${JSON.stringify(tags)}`);
    // The 1-byte matrix holds repeaters set to 2 bytes too.
    const one = page.locator('.hash-byte-btn[data-bytes="1"]');
    await tap(vp, one);
    await page.waitForFunction(() => document.querySelector('.hash-byte-btn.active')?.dataset.bytes === '1');
    const c00 = page.locator('#hashMatrix td.hash-cell[data-hex="03"]');
    await c00.scrollIntoViewIfNeeded();
    await tap(vp, c00);
    await page.waitForFunction(() => (document.getElementById('hashDetail')?.textContent || '').includes('0x03'));
    tags = await cellTags(page);
    assert(JSON.stringify(tags) === JSON.stringify(['2-byte', '1-byte']), `1-byte cell 03: tags ${JSON.stringify(tags)}`);
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

// 4. A theme change while Show all is open.
async function themeChange(browser, vp, theme) {
  const { ctx, page, errors } = await newPage(browser, vp, theme);
  try {
    await openCollisions(page, 1);
    const btn = page.locator('#collisionList .collision-show-all');
    await btn.scrollIntoViewIfNeeded();
    await tap(vp, btn);
    await page.waitForFunction(() => document.querySelectorAll('#collisionList tbody tr').length === 30);
    assert(await btn.evaluate(el => document.activeElement === el), 'focus on Show fewer after the tap');
    const before = await page.evaluate(() => ({ refreshes: window.__themeRefreshes, y: window.scrollY }));
    // The toggle in a second tab: this tab follows through the storage
    // event, and its own focus stays where it was.
    const other = await ctx.newPage();
    await other.goto(BASE + '/#/analytics?tab=overview', { waitUntil: 'domcontentloaded' });
    // On a phone the toggle sits in the menu; its checkbox is the control.
    await other.waitForFunction(() => document.getElementById('darkModeCheckbox'));
    await other.evaluate(() => document.getElementById('darkModeCheckbox').click());
    const next = theme === 'dark' ? 'light' : 'dark';
    await page.waitForFunction(t => document.documentElement.getAttribute('data-theme') === t, next);
    await page.waitForFunction(n => window.__themeRefreshes > n, before.refreshes);
    await page.waitForFunction(() => document.querySelector('#collisionList tbody tr'));
    const after = page.locator('#collisionList .collision-show-all');
    const state = await after.evaluate(el => ({
      expanded: el.getAttribute('aria-expanded'),
      text: el.textContent.trim(),
      focused: document.activeElement === el,
      shownRows: [...document.querySelectorAll('#collisionList tbody tr')].filter(tr => tr.getClientRects().length).length,
      count: (document.getElementById('collisionListCount')?.textContent || '').trim(),
      y: window.scrollY,
    }));
    assert(state.expanded === 'true' && state.text === 'Show fewer', `after the theme change the list folded: ${JSON.stringify(state)}`);
    assert(state.shownRows === 30 && state.count === '30 of 30', `rows after the theme change: ${JSON.stringify(state)}`);
    assert(state.focused, `keyboard focus left the button: ${JSON.stringify(state)}`);
    assert(Math.abs(state.y - before.y) <= 2, `the page jumped from ${before.y} to ${state.y}`);
    // A byte switch is a new list: it starts folded.
    await tap(vp, page.locator('.hash-byte-btn[data-bytes="2"]'));
    await tap(vp, page.locator('.hash-byte-btn[data-bytes="1"]'));
    await page.waitForFunction(() => document.querySelector('#collisionList .collision-show-all')?.getAttribute('aria-expanded') === 'false');
    await other.close();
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
      console.error('test-issue-1587-collision-phone-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1587-collision-phone-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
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
    for (const theme of THEMES) {
      await step(`${vp.mobile ? 'mobile' : 'desktop'} ${theme}: test-a11y-axe-1668 (its rules, viewport and readiness) passes with Local, Regional, Distant and Unknown rows`, () => axeAllKinds(browser, vp, theme));
      await step(`${vp.label} ${theme}: ${vp.mobile ? 'no Appearances, 11 px headers, names in at most two lines' : 'Appearances stays'}; "Clashes only on 1-byte paths"`, () => layout(browser, vp, theme));
      await step(`${vp.label} ${theme}: a tapped matrix cell tags each repeater with its own size`, () => matrixCells(browser, vp, theme));
      await step(`${vp.label} ${theme}: a theme change keeps "Show all" open and the focus on it`, () => themeChange(browser, vp, theme));
    }
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-1587-collision-phone-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-1587-collision-phone-e2e.js: PASS');
})();
