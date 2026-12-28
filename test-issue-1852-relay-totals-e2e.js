#!/usr/bin/env node
/* #1852 point 1 — E2E: the node page's relay numbers stay when the node
 * badges are off.
 *
 * The client config is answered with nodeBadges false (or true), and the
 * node detail of a real fixture repeater with area_relay_24h added, as the
 * server sends it since #1852 whatever nodeBadges says. Everything else is
 * the real server. At 1280x800 (mouse) and 375x560 (touch), light and
 * dark, from a cold start on the node page:
 *   - badges off: "Relayed 4,882 packets … passing on 812." shows in the
 *     Last Relayed row, without the sentence about the "Key relay" badge,
 *     and no badge request is made;
 *   - badges on: the same numbers with the badge sentence;
 *   - no sideways page scroll, no page error.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1852-relay-totals-e2e.js
 */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 12).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1852 relay numbers without the badges E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=5')).json();
  const rep = (nodesResp.nodes || nodesResp).find((n) => n && n.public_key && n.role === 'repeater');
  assert.ok(rep, 'the fixture has a repeater');
  const KEY = rep.public_key.toLowerCase();

  async function open(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme);
    const page = await ctx.newPage();
    const errors = [], badgeReqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    await page.route((u) => u.pathname === '/api/config/client', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.nodeBadges = o.badges;
      await route.fulfill({ response, json });
    });
    await page.route((u) => u.pathname === '/api/analytics/node-badges', (route) => {
      badgeReqs.push(route.request().url());
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ nodes: [] }) });
    });
    await page.route((u) => u.pathname.toLowerCase() === '/api/nodes/' + KEY, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.node.area_relay_24h = { relayed: 4882, passedOn: 812 };
      await route.fulfill({ response, json });
    });
    await page.goto(BASE + '/#/nodes/' + KEY, { waitUntil: 'domcontentloaded' });
    const text = await page.locator('#node-stats .node-area-relay').textContent({ timeout: 15000 });
    const sideways = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    await ctx.close();
    return { text, sideways, errors, badgeReqs };
  }

  const sizes = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
  ];
  for (const size of sizes) {
    for (const theme of ['light', 'dark']) {
      const tag = size.name + ' ' + theme;
      await step(tag + ': badges off, the relay numbers stay without the badge sentence', async () => {
        const r = await open({ viewport: size.viewport, touch: size.touch, theme, badges: false });
        assert.ok(r.text.includes('Relayed 4,882 packets in the last 24 hours'), r.text);
        assert.ok(r.text.includes('Another repeater was seen passing on 812.'), r.text);
        assert.ok(!/Key relay|badge/.test(r.text), 'badge sentence with the badges off: ' + r.text);
        assert.strictEqual(r.badgeReqs.length, 0, 'a badge request with the badges off');
        assert.ok(r.sideways <= 1, 'sideways scroll ' + r.sideways + ' px');
        assert.deepStrictEqual(r.errors, []);
      });
      await step(tag + ': badges on, the same numbers with the badge sentence', async () => {
        const r = await open({ viewport: size.viewport, touch: size.touch, theme, badges: true });
        assert.ok(r.text.includes('passing on 812. The “Key relay” badge counts only these packets'), r.text);
        assert.ok(r.sideways <= 1, 'sideways scroll ' + r.sideways + ' px');
        assert.deepStrictEqual(r.errors, []);
      });
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
