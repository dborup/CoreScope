#!/usr/bin/env node
/* E2E for #2129 (four figures a visitor read wrongly): Home's packets and
 * receptions, Tools > New Nodes / Node Changes "newest 200, since", and
 * Analytics > Clock Health chips, at 1280x800 and 375x560.
 * The answers are routed in (the fixture has none of these counts).
 * Usage: BASE_URL=http://localhost:13581 [SHOTS_DIR=dir] node test-issue-2129-figures-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const fs = require('fs');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SHOTS_DIR || '';
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const hex = (i) => String(i).padStart(64, '0');
const newNodes = Array.from({ length: 200 }, (_, i) => ({ publicKey: hex(i + 1), name: 'New' + i, role: 'repeater', areas: [], foreign: false, firstSeen: new Date(Date.UTC(2026, 10, 3) + i * 3600e3).toISOString() }));
const changes = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, publicKey: hex(i + 1), name: 'Chg' + i, role: 'repeater', foreign: false, changeType: 'role', oldValue: 'companion', newValue: 'repeater', detectedAt: new Date(Date.UTC(2026, 9, 1) + i * 3600e3).toISOString() }));
const skew = [].concat(
  Array.from({ length: 6 }, (_, i) => ({ pubkey: hex(100 + i), nodeName: 'Ok' + i, severity: 'ok', driftPerDaySec: 0, lastObservedTS: 1780000000 })),
  Array.from({ length: 5 }, (_, i) => ({ pubkey: hex(200 + i), nodeName: 'NoClock' + i, severity: 'no_clock', driftPerDaySec: 0, lastObservedTS: 1780000000 })),
  Array.from({ length: 2 }, (_, i) => ({ pubkey: hex(300 + i), nodeName: 'Bimodal' + i, severity: 'bimodal_clock', driftPerDaySec: 0, lastObservedTS: 1780000000 })));

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  for (const vp of [{ w: 1280, h: 800 }, { w: 375, h: 560 }]) {
    const tag = vp.w + 'x' + vp.h;
    console.log('\n=== ' + tag + ' ===');
    const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, hasTouch: vp.w < 500 });
    await ctx.addInitScript(() => { try { localStorage.setItem('meshcore-user-level', 'experienced'); } catch (e) {} });
    const page = await ctx.newPage();
    await page.route('**/api/stats', (r) => json(r, { totalPackets: 295163, totalTransmissions: 295163, totalObservations: 1153071, totalNodes: 2018, totalObservers: 31, packetsLastHour: 40000, packetsLast24h: 857908, counts: {} }));
    await page.route('**/api/analytics/new-nodes*', (r) => json(r, { newNodes }));
    await page.route('**/api/analytics/node-changes*', (r) => json(r, { nodeChanges: changes }));
    await page.route('**/api/nodes/clock-skew*', (r) => json(r, skew));
    const shot = async (n) => { if (SHOTS) await page.screenshot({ path: SHOTS + '/' + n + '-' + tag + '.png' }); };
    const noSideways = async () => {
      const w = await page.evaluate(() => document.documentElement.scrollWidth);
      assert(w <= vp.w, 'sideways scroll: scrollWidth ' + w + ' > ' + vp.w);
    };

    await step('Home: packets and receptions are named and separated', async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('#homeStats .home-stat'));
      const t = await page.textContent('#homeStats');
      assert(t.includes('295,163') && t.includes('857,908'), t);
      assert(/Packets stored/.test(t) && /Receptions 24h/.test(t), t);
      const clipped = await page.evaluate(() => Array.from(document.querySelectorAll('#homeStats .lbl')).filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
      assert(clipped.length === 0, 'labels clipped: ' + clipped.join(', '));
      await noSideways();
      await page.evaluate(() => document.getElementById('homeStats').scrollIntoView({ block: 'center' }));
      await shot('home');
    });
    await step('New Nodes: the newest 200, since when', async () => {
      await page.goto(BASE + '/#/tools/new-nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => /newest/.test((document.getElementById('new-nodes-status') || {}).textContent || ''));
      const t = await page.textContent('#new-nodes-status');
      assert(/200 of the newest 200 new nodes, since 2026-11-03/.test(t), t);
      await noSideways();
      await shot('new-nodes');
    });
    await step('Node Changes: the newest 200, since when', async () => {
      await page.goto(BASE + '/#/tools/node-changes', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => /newest/.test((document.getElementById('node-changes-status') || {}).textContent || ''));
      const t = await page.textContent('#node-changes-status');
      assert(/200 of the newest 200 changes, since 2026-10-01/.test(t), t);
      await noSideways();
      await shot('node-changes');
    });
    await step('Clock Health: chips add up to All and a chip lists its rows', async () => {
      await page.goto(BASE + '/#/analytics?tab=clock-health', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.clock-filter-btn');
      const chips = await page.$$eval('.clock-filter-btn', (bs) => bs.map((b) => b.textContent.trim()));
      const n = (l) => { const c = chips.find((x) => x.startsWith(l)); return c ? Number(c.match(/\((\d+)\)/)[1]) : null; };
      assert(n('All') === 13, chips.join(' | '));
      assert(n('No Clock') === 5 && n('Bimodal') === 2, chips.join(' | '));
      assert(['OK', 'Warning', 'Critical', 'Absurd', 'Bimodal', 'No Clock'].reduce((a, l) => a + (n(l) || 0), 0) === 13, 'chips do not add up: ' + chips.join(' | '));
      await page.click('.clock-filter-btn[data-filter="no_clock"]');
      const rows = await page.$$eval('#clock-health-table tbody tr', (r) => r.length);
      assert(rows === 5, 'No Clock chip lists ' + rows + ' rows');
      await page.click('.clock-filter-btn[data-filter="all"]');
      await noSideways();
      await shot('clock-health');
    });
    await step('Nodes: the page with the pills draws without sideways scroll (the counts are asserted in the Go tests)', async () => {
      await page.unroute('**/api/stats');
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodesBody tr[data-key], #nodesBody tr');
      await shot('nodes');
      await noSideways();
    });
    await ctx.close();
  }
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
