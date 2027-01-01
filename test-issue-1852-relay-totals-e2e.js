#!/usr/bin/env node
/* #2072 (was #1852 point 1) — E2E: the long paragraph under Last Relayed
 * is gone; the short line stays.
 *
 * The client config is answered with nodeBadges false (or true), and the
 * node detail of a real fixture repeater with area_relay_24h added, as the
 * server still sends it. Everything else is the real server. At 1280x800
 * (mouse) and 375x560 (touch), light and dark, with the badges on and off,
 * on the full node page and (from 1024 px) in the side pane:
 *   - the Last Relayed row shows the short line, ending "excluding adverts)",
 *     and nothing of the old paragraph ("Relayed 4,882 packets … including
 *     adverts", "Another repeater was seen passing on", "Key relay" badge
 *     sentence, "We only see routes"); no .node-area-relay element;
 *   - badges off: no badge request is made;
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
    await page.goto(BASE + o.hash(KEY), { waitUntil: 'domcontentloaded' });
    const cell = page.locator(o.cell);
    await cell.waitFor({ timeout: 15000 });
    const text = await cell.textContent();
    const oldEls = await page.locator('.node-area-relay').count();
    const sideways = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    await ctx.close();
    return { text, oldEls, sideways, errors, badgeReqs };
  }

  const sizes = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
  ];
  // The full page has a table row, the side pane (from 1024 px) a dl.
  const views = [
    { name: 'full page', hash: (k) => '#/nodes/' + k, cell: 'td:has-text("Last Relayed") + td' },
    { name: 'side pane', hash: (k) => '#/nodes?node=' + k, cell: 'dt:has-text("Last Relayed") + dd', minWidth: 1024 },
  ];
  const GONE = /Relayed [\d,]+ packets?|including adverts|Another repeater|passing on|Key relay|badge|We only see routes|real number can be higher/;
  const check = (r, badges) => {
    assert.ok(/, excluding adverts\)/.test(r.text), 'the short line lost ", excluding adverts)": ' + r.text);
    assert.ok(/\d+ relays\/hr, \d+ relays\/24h/.test(r.text), 'the short line lost its counts: ' + r.text);
    assert.ok(!GONE.test(r.text), 'the long paragraph is still there: ' + r.text);
    assert.strictEqual(r.oldEls, 0, '.node-area-relay is still in the page');
    if (!badges) assert.strictEqual(r.badgeReqs.length, 0, 'a badge request with the badges off');
    assert.ok(r.sideways <= 1, 'sideways scroll ' + r.sideways + ' px');
    assert.deepStrictEqual(r.errors, []);
  };
  for (const size of sizes) {
    for (const view of views) {
      if (view.minWidth && size.viewport.width < view.minWidth) continue;
      for (const theme of ['light', 'dark']) {
        for (const badges of [false, true]) {
          const tag = size.name + ' ' + theme + ' ' + view.name + ' badges ' + (badges ? 'on' : 'off');
          await step(tag + ': Last Relayed keeps the short line, the paragraph is gone', async () => {
            check(await open({ viewport: size.viewport, touch: size.touch, theme, badges, hash: view.hash, cell: view.cell }), badges);
          });
        }
      }
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
