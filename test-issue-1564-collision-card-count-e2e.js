#!/usr/bin/env node
/**
 * #1564 — Hash Issues: the "Prefix collisions" card and the Collision Risk
 * list it links to count the same thing, for 1-, 2- and 3-byte.
 *
 * Before the fix, the 1-byte card counted matrix cells (which include
 * repeaters set to 2- or 3-byte paths, #1218) while the list counted only
 * repeaters set to 1 byte: the CI fixture showed "Prefix collisions 1"
 * (cell 1F) above "No 1-byte collisions detected".
 *
 * At 1280x800 (click) and 375x560 (touch, real taps):
 *  1. Real fixture, each byte size: the card number equals the list rows,
 *     the scope line says what is counted, a nonzero card scrolls to the
 *     list, and the 1-byte list has the 1F row the card counts.
 *  2. Stubbed: a 2-byte group with two colliding prefixes is 2 on the card
 *     (it was 1: one group), and an older-shaped 1-byte response with a
 *     shared cell but no list rows is a 0 that is not a control.
 *  3. Prefix Tool: the About text no longer claims the Hash Issues
 *     definition (review finding 1).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1564-collision-card-count-e2e.js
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
  { label: 'desktop 1280x800', opts: { viewport: { width: 1280, height: 800 } }, mobile: false },
  { label: 'phone 375x560', opts: { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true }, mobile: true },
];

async function newPage(browser, vp) {
  const ctx = await browser.newContext(vp.opts);
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // The boot theme refresh rebuilds the tab once; wait for it before tapping.
  await ctx.addInitScript(() => {
    window.addEventListener('theme-refresh', () => { window.__collisionsThemeReady = true; }, { once: true });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors };
}

async function openCollisions(page) {
  await page.goto(BASE + '/#/analytics?tab=collisions', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collisionsThemeReady);
  await page.waitForFunction(() => document.querySelector('#hashMatrix .analytics-stat-value'));
}

async function selectBytes(page, vp, bytes) {
  const btn = page.locator(`.hash-byte-btn[data-bytes="${bytes}"]`);
  if (!(await btn.evaluate(el => el.classList.contains('active')))) {
    await (vp.mobile ? btn.tap() : btn.click());
  }
  await page.waitForFunction(b => document.querySelector('.hash-byte-btn.active')?.dataset.bytes === String(b)
    && (document.getElementById('collisionRiskTitle')?.textContent || '').includes(b + '-Byte'), bytes);
}

const card = page => page.locator('#hashMatrix .analytics-stat-card').filter({ hasText: 'Prefix collisions' });

async function cardAndRows(page) {
  const c = card(page);
  const count = Number((await c.locator('.analytics-stat-value').textContent()).replace(/[^0-9]/g, ''));
  const tag = await c.evaluate(el => el.tagName);
  const prefixes = (await page.locator('#collisionList tbody tr > td:first-child').allTextContents()).map(s => s.trim());
  return { count, tag, prefixes };
}

async function assertActivatesList(page, vp) {
  // Start from the top so the scroll is observable at both sizes.
  await page.evaluate(() => window.scrollTo(0, 0));
  const c = card(page);
  await (vp.mobile ? c.tap() : c.click());
  await page.waitForFunction(() => {
    const r = document.getElementById('collisionRiskSection').getBoundingClientRect();
    return r.top >= -2 && r.top < window.innerHeight - 40;
  });
}

async function realFixture(browser, vp) {
  const { ctx, page, errors } = await newPage(browser, vp);
  try {
    const data = await (await page.request.get(BASE + '/api/analytics/hash-collisions')).json();
    await openCollisions(page);
    for (const bytes of [1, 2, 3]) {
      await selectBytes(page, vp, bytes);
      const { count, tag, prefixes } = await cardAndRows(page);
      assert(count === prefixes.length, `${bytes}-byte: card says ${count}, list shows ${prefixes.length} row(s) ${JSON.stringify(prefixes)}`);
      assert(count === (data.by_size[bytes].collisions || []).length, `${bytes}-byte: card differs from the server's list`);
      const desc = (await page.locator('#collisionRiskDesc').textContent()).trim();
      // #1580: the 2-byte view counts repeaters set to 2 and 3 bytes.
      const scopeOK = bytes === 1 ? /every repeater/i.test(desc) && /2- or 3-byte/.test(desc)
        : bytes === 2 ? desc.includes('set to 2- or 3-byte') && desc.includes('first 2 bytes')
          : desc.includes('set to 3-byte') && !desc.includes('2- or 3-byte');
      assert(scopeOK,
        `${bytes}-byte scope line: ${JSON.stringify(desc)}`);
      const box = await page.locator('#collisionRiskDesc').boundingBox();
      assert(box && box.x + box.width <= vp.opts.viewport.width + 1, `${bytes}-byte scope line overflows the viewport`);
      if (count > 0) {
        assert(tag === 'BUTTON', `${bytes}-byte: nonzero card must be a button`);
        await assertActivatesList(page, vp);
      } else {
        assert(tag === 'DIV', `${bytes}-byte: zero card must not be a control`);
        assert((await page.locator('#collisionList').textContent()).includes(`No ${bytes}-byte`), `${bytes}-byte: empty list message missing`);
      }
      if (bytes === 1) {
        // The CI fixture's 1F cell: a 1-byte and a 2-byte repeater.
        const cell = data.by_size['1'].one_byte_cells['1F'] || [];
        assert(cell.length >= 2, 'fixture precondition: cell 1F holds two repeaters');
        assert(prefixes.includes('1F'), `1-byte list must show the 1F row the card counts, got ${JSON.stringify(prefixes)}`);
      }
    }
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

function stubFixture() {
  const n = (pk, hs) => ({ public_key: pk.padEnd(64, '0'), name: 'Rep ' + pk, role: 'repeater', hash_size: hs });
  const row = (prefix, nodes) => ({ prefix, byte_size: prefix.length / 2, appearances: nodes.length, nodes, classification: 'unknown', with_coords: 0 });
  const g = [n('ab12a1', 2), n('ab12b2', 2), n('ab34a3', 2), n('ab34b4', 2)];
  const one = [n('1f01', 1), n('1f02', 2)];
  return { inconsistent_nodes: [], by_size: {
    // Older shape: a shared cell, but the list has no row for it.
    1: { stats: { total_nodes: 6, using_this_size: 1, unique_prefixes: 1, collision_count: 0 }, one_byte_cells: { '1F': one }, collisions: [] },
    2: { stats: { total_nodes: 6, using_this_size: 4, unique_prefixes: 2, collision_count: 2 },
      two_byte_cells: { AB: { group_nodes: g, max_collision: 2, collision_count: 2, two_byte_map: { AB12: g.slice(0, 2), AB34: g.slice(2) } } },
      collisions: [row('AB12', g.slice(0, 2)), row('AB34', g.slice(2))] },
    3: { stats: { total_nodes: 6, using_this_size: 0, unique_prefixes: 0, collision_count: 0 }, collisions: [] },
  } };
}

async function stubbed(browser, vp) {
  const { ctx, page, errors } = await newPage(browser, vp);
  try {
    const fixture = stubFixture();
    await ctx.route('**/api/analytics/hash-collisions*', route => route.fulfill({ json: fixture }));
    await openCollisions(page);
    await selectBytes(page, vp, 1);
    let r = await cardAndRows(page);
    assert(r.count === 0 && r.tag === 'DIV' && r.prefixes.length === 0, `1-byte stub: card ${r.count} (${r.tag}), rows ${r.prefixes.length}`);
    await selectBytes(page, vp, 2);
    r = await cardAndRows(page);
    assert(r.count === 2 && r.prefixes.length === 2, `2-byte stub: card ${r.count}, rows ${JSON.stringify(r.prefixes)}`);
    await assertActivatesList(page, vp);
    assert(!errors.length, 'page errors: ' + errors.join('; '));
  } finally {
    await ctx.close();
  }
}

async function prefixToolText(browser, vp) {
  const { ctx, page, errors } = await newPage(browser, vp);
  try {
    await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
    const about = page.locator('#analyticsContent div', { hasText: 'About these numbers' }).last();
    await about.waitFor({ state: 'attached' });
    const text = (await about.textContent()).replace(/\s+/g, ' ');
    assert(!/same definition/i.test(text), 'About text still claims the Hash Issues definition');
    assert(text.includes('configured for exactly that hash size'), 'About text says exactly that size');
    assert(text.includes('its 2-byte view repeaters set to 3 bytes'), 'About text names the Hash Issues difference');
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
      console.error('test-issue-1564-collision-card-count-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1564-collision-card-count-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  for (const vp of VIEWPORTS) {
    await step(`${vp.label}: card equals the Collision Risk rows for 1-, 2- and 3-byte (CI fixture)`, () => realFixture(browser, vp));
    await step(`${vp.label}: card counts prefixes, never a list it cannot show (stubbed)`, () => stubbed(browser, vp));
  }

  await step('Prefix Tool: About text no longer claims the Hash Issues definition', () => prefixToolText(browser, VIEWPORTS[0]));

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-1564-collision-card-count-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-1564-collision-card-count-e2e.js: PASS');
})();
