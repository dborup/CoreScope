#!/usr/bin/env node
/**
 * #1786 — Hash Issues: the Collision Risk list ranks prefix groups by the
 * first-hop neighbours a pair shares and by the closest pair, and names
 * that pair in the row.
 *
 * Stubbed /api/analytics/hash-collisions in the shape the server sends: the
 * issue's 49 group (two repeaters 1 km apart that share 8 neighbours, a
 * third ~365 km away, so the closest pair makes it Local), a group without
 * positions whose pair shares 2 neighbours, a group whose closest pair is
 * not its best pair, and a group with no neighbour data. From a cold start
 * on Home, through the navigation, at 1280x800 (click) and 375x560 (touch),
 * in the light and the dark theme:
 *
 *  1. The 49 group is the first row, Local, and its row names Alpha ↔ Bravo
 *     with the distance, "8 neighbours in common" and "neighbours of each
 *     other"; a row whose closest pair is another pair names both; unknown
 *     reads "unknown", never 0.
 *  2. The pair lines are on the page without a horizontal scroll and have
 *     a text contrast of at least 4.5:1.
 *  3. The legend says the assessment follows the closest pair and how the
 *     list is ordered.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1786-collision-pairs-e2e.js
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
const THEMES = ['light', 'dark'];

const k = t => t.padEnd(64, '0');
const node = (t, name, lat, lon) => ({ public_key: k(t), name, role: 'repeater', hash_size: 1, lat: lat || 0, lon: lon || 0 });
const pair = (a, b, dist, common, adj) => ({ a: k(a), b: k(b), dist_km: dist, common_neighbors: common, are_neighbors: adj });

function fixture() {
  const rows = [
    { prefix: '49', byte_size: 1, appearances: 3, classification: 'local', with_coords: 3, max_dist_km: 365.2,
      min_dist_km: 1.0, closest_pair: [k('4911'), k('4932')], max_common_neighbors: 8, pair_count: 3,
      nodes: [node('4911', 'Alpha Rooftop', 55.6761, 12.5683), node('4932', 'Bravo Mast', 55.6851, 12.5683), node('4999', 'Charlie Far', 52.3906, 13.0645)],
      pairs: [pair('4911', '4932', 1.0, 8, true), pair('4932', '4999', 364.3, null, null), pair('4911', '4999', 365.2, null, null)] },
    { prefix: 'E5', byte_size: 1, appearances: 2, classification: 'incomplete', with_coords: 0, max_dist_km: 0,
      min_dist_km: null, closest_pair: null, max_common_neighbors: 2, pair_count: 1,
      nodes: [node('e511', 'India'), node('e522', 'Juliet')], pairs: [pair('e511', 'e522', null, 2, false)] },
    { prefix: '2B', byte_size: 1, appearances: 3, classification: 'local', with_coords: 3, max_dist_km: 30,
      min_dist_km: 0.4, closest_pair: [k('2b22'), k('2b33')], max_common_neighbors: 1, pair_count: 3,
      nodes: [node('2b11', 'Kilo Hill', 55.0, 10.0), node('2b22', 'Lima Tower', 55.2, 10.0), node('2b33', 'Mike Roof', 55.2036, 10.0)],
      pairs: [pair('2b11', '2b22', 22.2, 1, false), pair('2b22', '2b33', 0.4, 0, false), pair('2b11', '2b33', 22.6, 0, false)] },
    { prefix: 'C3', byte_size: 1, appearances: 2, classification: 'distant', with_coords: 2, max_dist_km: 355.4,
      min_dist_km: 355.4, closest_pair: [k('c311'), k('c322')], max_common_neighbors: null, pair_count: 1,
      nodes: [node('c311', 'November', 55.6761, 12.5683), node('c322', 'Oscar', 52.52, 13.405)],
      pairs: [pair('c311', 'c322', 355.4, null, null)] },
  ];
  const cells1 = {};
  for (const r of rows) cells1[r.prefix] = r.nodes;
  return { inconsistent_nodes: [], by_size: {
    1: { stats: { total_nodes: 40, using_this_size: 10, unique_prefixes: 4, collision_count: 4 }, one_byte_cells: cells1, collisions: rows },
    2: { stats: { total_nodes: 40, using_this_size: 0, unique_prefixes: 0, collision_count: 0 }, two_byte_cells: {}, collisions: [] },
    3: { stats: { total_nodes: 40, using_this_size: 0, unique_prefixes: 0, collision_count: 0 }, collisions: [] },
  } };
}

async function newPage(browser, vp, theme) {
  const ctx = await browser.newContext(vp.opts);
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await ctx.route('**/api/analytics/hash-collisions*', route => route.fulfill({ json: fixture() }));
  await ctx.addInitScript(t => {
    try { localStorage.setItem('meshcore-theme', t); } catch (_) {}
    window.__themeRefreshes = 0;
    window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  }, theme);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors };
}

const tap = (vp, loc) => vp.mobile ? loc.tap() : loc.click();

async function openHashIssues(page, vp) {
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  if (vp.mobile) {
    await tap(vp, page.locator('[data-bottom-nav-tab="more"]'));
    await tap(vp, page.locator('[data-bottom-nav-more-route="analytics"]'));
  } else {
    await page.waitForSelector('#navMoreBtn');
    const link = page.locator('.nav-links a[data-route="analytics"]');
    if (await link.isVisible()) await tap(vp, link);
    else { await tap(vp, page.locator('#navMoreBtn')); await tap(vp, page.locator('#navMoreMenu a[href="#/analytics"]')); }
  }
  const tab = page.locator('.tab-btn[data-tab="collisions"]');
  await tab.scrollIntoViewIfNeeded();
  await tap(vp, tab);
  // The first theme-refresh redraws the list: read it after that.
  await page.waitForFunction(() => window.__themeRefreshes > 0);
  await page.waitForFunction(() => document.querySelector('#collisionList tbody tr .collision-pairs'));
  const one = page.locator('.hash-byte-btn[data-bytes="1"]');
  if ((await one.getAttribute('class')).indexOf('active') < 0) {
    await tap(vp, one);
    await page.waitForFunction(() => document.querySelector('.hash-byte-btn.active')?.dataset.bytes === '1');
  }
}

async function collisionList(browser, vp, theme) {
  const { ctx, page, errors } = await newPage(browser, vp, theme);
  try {
    await openHashIssues(page, vp);
    const r = await page.evaluate(() => {
      // The text colour against the first opaque background up the tree.
      const lum = c => {
        const m = c.match(/[\d.]+/g).map(Number);
        const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
      };
      const bgOf = el => {
        for (let e = el; e; e = e.parentElement) {
          const bg = getComputedStyle(e).backgroundColor;
          const m = bg.match(/[\d.]+/g);
          if (m && (m.length < 4 || Number(m[3]) > 0.9)) return bg;
        }
        return 'rgb(255,255,255)';
      };
      const rows = [...document.querySelectorAll('#collisionList tbody tr')];
      return {
        theme: document.documentElement.getAttribute('data-theme'),
        prefixes: rows.map(tr => tr.querySelector('td.mono')?.textContent),
        badge: rows[0].querySelector('.collision-class')?.textContent.trim(),
        lines: rows.map(tr => [...tr.querySelectorAll('.collision-pairs > div')].map(d => d.textContent.replace(/\s+/g, ' ').trim())),
        contrast: [...document.querySelectorAll('.collision-pairs')].map(el => {
          const a = lum(getComputedStyle(el).color), b = lum(bgOf(el));
          return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
        }),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        pairsInside: [...document.querySelectorAll('.collision-pairs')].every(el => { const b = el.getBoundingClientRect(); return b.left >= 0 && b.right <= window.innerWidth + 0.5 && b.height > 0; }),
        legend: (document.querySelector('#collisionList > div.text-muted:last-child')?.textContent || '').replace(/\s+/g, ' '),
      };
    });
    console.log(`    ${theme}: rows ${r.prefixes.join(',')}; 49: ${JSON.stringify(r.lines[0])}; contrast ${r.contrast.join(', ')}`);
    assert(r.theme === theme, `theme ${r.theme}, want ${theme}`);
    assert(r.prefixes.join(',') === '49,E5,2B,C3', `order ${r.prefixes}`);
    assert(/Local/.test(r.badge), `49 badge ${r.badge}`);
    assert(r.lines[0].length === 1 && /Alpha Rooftop ↔ Bravo Mast: 1\.0 km · 8 neighbours in common · neighbours of each other/.test(r.lines[0][0]), `49 line ${JSON.stringify(r.lines[0])}`);
    assert(/India ↔ Juliet: distance unknown · 2 neighbours in common/.test(r.lines[1][0]), `E5 line ${JSON.stringify(r.lines[1])}`);
    assert(r.lines[2].length === 2 && /Kilo Hill ↔ Lima Tower/.test(r.lines[2][0]) && /Closest: Lima Tower ↔ Mike Roof, 400 m/.test(r.lines[2][1]), `2B lines ${JSON.stringify(r.lines[2])}`);
    assert(/neighbours unknown/.test(r.lines[3][0]) && !/\b0 neighbours/.test(r.lines[3][0]), `C3 line ${JSON.stringify(r.lines[3])}`);
    assert(r.overflow <= 0, `page scrolls sideways by ${r.overflow}px`);
    assert(r.pairsInside, 'a pair line sticks out of the viewport');
    assert(r.contrast.every(c => c >= 4.5), `pair line contrast ${r.contrast}`);
    assert(/closest pair/i.test(r.legend) && /every pair/.test(r.legend) && /neighbours in common/.test(r.legend), `legend: ${r.legend}`);
    const first = page.locator('#collisionList tbody tr').first().locator('.collision-pairs');
    await first.scrollIntoViewIfNeeded();
    assert(await first.isVisible(), 'the 49 pair line is not visible');
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/1786-${vp.label}-${theme}-list.png` });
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
      console.error('test-issue-1786-collision-pairs-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1786-collision-pairs-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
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
      await step(`${vp.label} ${theme}: Collision Risk lists the 49 group first and names its pairs`, () => collisionList(browser, vp, theme));
    }
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-1786-collision-pairs-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-1786-collision-pairs-e2e.js: PASS');
})();
