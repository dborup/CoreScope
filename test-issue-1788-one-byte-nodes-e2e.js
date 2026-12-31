#!/usr/bin/env node
/* #1788/#2052: the old one-byte list now lives in Nodes by hash size.
 * Browser checks use only a local Go server and its migrated fixture copy.
 */
'use strict';
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { getReady } = require('./tests/e2e-api-ready');
const BASE = process.env.BASE_URL || 'http://localhost:13581';
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
const params = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
const keys = (page) => page.$$eval('#hashNodesTable tbody:not([hidden]) tr', rows => rows.map(r => decodeURIComponent((r.dataset.value || '').replace('#/nodes/', ''))));
const visibleCount = (page) => page.locator('#hashNodesTable tbody:not([hidden]) tr').count();
const waitView = (page) => page.waitForFunction(() => {
  const count = document.querySelector('#hashNodesCount');
  return count && count.textContent.includes(' of ');
}, null, { timeout: 30000 });

(async () => {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (e) {
    if (requireChromium) throw e;
    console.log('test-issue-1788-one-byte-nodes-e2e.js: SKIP (Chromium unavailable)');
    return;
  }
  try {
    const all = JSON.parse(await getReady(BASE, '/api/analytics/hash-sizes'));
    const area = (all.nodes || []).find(n => n.kommune && n.kommune.code);
    const areaCode = area ? area.kommune.code : '0751';
    const scoped = JSON.parse(await getReady(BASE, '/api/analytics/hash-sizes?kommune=' + encodeURIComponent(areaCode)));
    await step('API exposes one typed row per node and retains both legacy lists', async () => {
      assert.ok(Array.isArray(all.nodes) && all.nodes.length > 10);
      assert.ok(Array.isArray(all.oneByteNodes) && Array.isArray(all.multiByteNodes));
      assert.ok(all.nodes.every(n => ['pubkey', 'name', 'role', 'hashSize', 'evidence', 'adverts', 'lastAdvert', 'kommune', 'postnummer'].every(k => Object.hasOwn(n, k))));
    });
    await step('DAGI API scope is a subset of the unscoped node list', async () => {
      const set = new Set(all.nodes.map(n => n.pubkey));
      assert.ok(scoped.nodes.every(n => set.has(n.pubkey)));
      assert.ok(scoped.nodes.length <= all.nodes.length);
    });
    for (const width of [1280, 375]) {
      for (const selectedArea of [false, true]) {
        const label = width + 'px ' + (selectedArea ? 'DAGI' : 'all areas');
        const ctx = await browser.newContext({ viewport: { width, height: 800 }, isMobile: width === 375, hasTouch: width === 375 });
        const page = await ctx.newPage();
        page.setDefaultTimeout(20000);
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));
        const expected = selectedArea ? scoped.nodes : all.nodes;
        const hash = '/#/analytics?tab=hashsizes' + (selectedArea ? '&kommune=' + encodeURIComponent(areaCode) : '');
        try {
          await page.goto(BASE + hash, { waitUntil: 'domcontentloaded' });
          await waitView(page);
          await step(label + ': one new table and no old tables', async () => {
            assert.equal(await page.locator('#hashNodesTable').count(), 1);
            assert.equal(await page.locator('#oneByteTable, #mbAdoptersTable').count(), 0);
            assert.equal((await page.locator('#hashNodesSection h3').textContent()).trim(), 'Nodes by hash size');
          });
          await step(label + ': initial rows match API order', async () => {
            assert.deepEqual(await keys(page), expected.slice(0, 10).map(n => n.pubkey));
            assert.equal((await page.locator('#hashNodesCount').textContent()).trim(), Math.min(expected.length, 10) + ' of ' + expected.length);
          });
          await step(label + ': matrix totals match scoped roles', async () => {
            const sum = await page.$$eval('.hash-node-matrix-cell', buttons => buttons.reduce((n, b) => n + Number(b.textContent), 0));
            assert.equal(sum, expected.filter(n => ['repeater', 'companion', 'room', 'sensor'].includes(String(n.role).toLowerCase())).length);
            const matrixWidth = await page.$eval('.hash-node-matrix', el => el.getBoundingClientRect().width);
            assert.ok(matrixWidth <= Math.min(560, width) + 1, 'matrix width ' + matrixWidth);
          });
          await step(label + ': hash size filter writes the URL and intersects API rows', async () => {
            await page.click('[data-hash-filter="hs"][data-value="1"]');
            assert.equal((await params(page)).hs, '1');
            assert.deepEqual(await keys(page), expected.filter(n => n.hashSize === 1).slice(0, 10).map(n => n.pubkey));
          });
          await step(label + ': role filter combines with hash size', async () => {
            await page.click('[data-hash-filter="role"][data-value="repeater"]');
            const p = await params(page); assert.equal(p.hs, '1'); assert.equal(p.role, 'repeater');
            assert.deepEqual(await keys(page), expected.filter(n => n.hashSize === 1 && String(n.role).toLowerCase() === 'repeater').slice(0, 10).map(n => n.pubkey));
          });
          await step(label + ': evidence filter combines with size and role', async () => {
            await page.click('[data-hash-filter="ev"][data-value="unknown"]');
            const p = await params(page); assert.equal(p.ev, 'unknown');
            assert.deepEqual(await keys(page), expected.filter(n => n.hashSize === 1 && String(n.role).toLowerCase() === 'repeater' && n.evidence === 'unknown').slice(0, 10).map(n => n.pubkey));
          });
          await step(label + ': sort choice is deep linked', async () => {
            await page.click('th[data-hash-sort="name"]');
            assert.equal((await params(page)).hssort, 'name');
            assert.equal(await page.getAttribute('th[data-hash-sort="name"]', 'aria-sort'), 'ascending');
          });
          await step(label + ': reload restores combined filters and sort', async () => {
            await page.reload({ waitUntil: 'domcontentloaded' }); await waitView(page);
            const p = await params(page);
            assert.equal(p.hs, '1'); assert.equal(p.role, 'repeater'); assert.equal(p.ev, 'unknown'); assert.equal(p.hssort, 'name');
            if (selectedArea) assert.equal(p.kommune, areaCode);
          });
          await step(label + ': Show all expands and collapses the scoped list', async () => {
            await page.click('[data-hash-filter="hs"][data-value="all"]');
            await page.click('[data-hash-filter="role"][data-value="all"]');
            await page.click('[data-hash-filter="ev"][data-value="all"]');
            const btn = page.locator('#hashNodesShowAll');
            if (expected.length > 10) {
              assert.ok(await btn.isVisible());
              await btn.click(); assert.equal(await visibleCount(page), expected.length);
              await btn.click(); assert.equal(await visibleCount(page), 10);
            } else assert.ok(!(await btn.isVisible()));
          });
          await step(label + ': phone role is under name, page stays within viewport', async () => {
            const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth,
              roleHeader: getComputedStyle(document.querySelector('th.hash-node-role-col')).display,
              roleColumn: document.querySelector('td.hash-node-role-col') && getComputedStyle(document.querySelector('td.hash-node-role-col')).display,
              roleInline: document.querySelector('.hash-node-role-inline') && getComputedStyle(document.querySelector('.hash-node-role-inline')).display }));
            assert.ok(widths.page <= width + 1, JSON.stringify(widths));
            if (width === 375) assert.equal(widths.roleHeader, 'none');
            if (width === 1280) assert.notEqual(widths.roleHeader, 'none');
            if (expected.length && width === 375) { assert.equal(widths.roleColumn, 'none'); assert.notEqual(widths.roleInline, 'none'); }
            if (expected.length && width === 1280) assert.notEqual(widths.roleColumn, 'none');
          });
          await step(label + ': no page errors', async () => assert.deepEqual(errors, []));
        } finally { await ctx.close(); }
      }
    }
    await step('matrix click sets role and size filters', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      try {
        await page.goto(BASE + '/#/analytics?tab=hashsizes', { waitUntil: 'domcontentloaded' }); await waitView(page);
        const cell = page.locator('.hash-node-matrix-cell').filter({ hasText: /^[1-9]/ }).first();
        const size = await cell.getAttribute('data-hash-size'), role = await cell.getAttribute('data-hash-role');
        await cell.click();
        const p = await params(page); assert.equal(p.hs, size); assert.equal(p.role, role);
        assert.deepEqual(await keys(page), all.nodes.filter(n => String(n.hashSize) === size && String(n.role).toLowerCase() === role).slice(0, 10).map(n => n.pubkey));
      } finally { await ctx.close(); }
    });
    await step('old mbf and obf links render without error', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(String(e)));
      try { await page.goto(BASE + '/#/analytics?tab=hashsizes&mbf=confirmed&obf=suspected'); await waitView(page);
        assert.equal(await page.locator('#hashNodesTable').count(), 1); assert.deepEqual(errors, []);
      } finally { await ctx.close(); }
    });
  } finally { await browser.close(); }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
