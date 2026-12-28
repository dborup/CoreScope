#!/usr/bin/env node
/* Review PR#1148 J4 — Home → My Mesh card: the "Node page →" button (and its
 * row mates) has a 44 px touch target on a phone (hit area only, the card does not grow), and keeps its compact look
 * on a desktop. At 375x560 with touch; at 1280x800 the button stays under
 * 44 px.
 * Run: BASE_URL=http://localhost:13581 node test-1148-j4-node-page-tap-e2e.js */
'use strict';
const { chromium } = require('playwright');
const { openMyMeshCard } = require('./tests/e2e-my-mesh-card');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== J4 My Mesh node-page tap target against ' + BASE + ' ===\n');
  const errors = [];
  const nodes = await (await fetch(BASE + '/api/nodes?limit=1')).json();
  const pk = nodes.nodes && nodes.nodes[0] && nodes.nodes[0].public_key;
  assert(pk, 'the server has no node to put on the card');

  async function heightAt(viewport, touch) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.evaluate((k) => {
      localStorage.setItem('meshcore-user-level', 'experienced');
      localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey: k, name: 'J4', addedAt: new Date().toISOString() }]));
    }, pk);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const card = `.my-node-card[data-key="${pk}"]`;
    if (touch) await openMyMeshCard(page.locator(card));
    const sel = `${card} .mnc-btn[data-action="node"]`;
    await page.waitForSelector(sel);
    const r = await page.evaluate((s) => {
      const b = document.querySelector(s);
      b.scrollIntoView({ block: 'center' });
      const q = b.getBoundingClientRect();
      const cx = q.left + q.width / 2, cy = q.top + q.height / 2;
      // The hit area: how far above/below the centre a tap still lands on the button.
      const hits = (y) => { const e = document.elementFromPoint(cx, y); return !!e && (e === b || b.contains(e)); };
      let up = 0, down = 0;
      while (up < 40 && hits(cy - up - 1)) up++;
      while (down < 40 && hits(cy + down + 1)) down++;
      const card = b.closest('.my-node-card');
      return { h: q.height, hit: up + down + 1, card: card.getBoundingClientRect().height, sideways: document.documentElement.scrollWidth > innerWidth };
    }, sel);
    await ctx.close();
    return r;
  }

  await step('375x560 touch: the "Node page →" tap area is at least 44 px high, nothing scrolls sideways', async () => {
    const r = await heightAt({ width: 375, height: 560 }, true);
    assert(r.hit >= 44, 'hit area ' + r.hit + ' px (button ' + r.h + ')');
    assert(!r.sideways, 'the page scrolls sideways');
  });
  await step('1280x800: the desktop look is unchanged (compact button)', async () => {
    const r = await heightAt({ width: 1280, height: 800 }, false);
    assert(r.h < 40, 'height ' + r.h);
  });
  await step('no uncaught page error', async () => { assert(!errors.length, errors.join(' | ')); });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
