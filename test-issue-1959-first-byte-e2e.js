#!/usr/bin/env node
/**
 * #1959 — Prefix Tool: a 2-byte or 3-byte suggestion also has a free first
 * byte, and the result and the check say so.
 *
 * Browser suite against a running server (BASE_URL); /api/nodes and the
 * neighbour graph are answered by Playwright routes with fixed sets:
 *
 *   FREE   no place; every usable first byte is held except 77 (and FE twice)
 *   NEAR   place at 56.0,10.0; the only repeater in reach is FE (39 km);
 *          every other usable first byte is held 333 km away
 *   NONE   place; every usable first byte is held once in reach, FE twice
 *
 * At 1280x800 (mouse) and 375x560 (touch, real taps from a cold start),
 * light and dark.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1959-first-byte-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function key(prefix, fill) { return (prefix + (fill || '0').repeat(64)).slice(0, 64).toLowerCase(); }
const PLACE = key('5a', '1');
const ts = new Date().toISOString();
function node(pk, name, role, lat, lon) {
  return { public_key: pk, name, role, lat, lon, last_seen: ts, last_heard: ts, hash_size: 1 };
}
const hex2 = i => i.toString(16).padStart(2, '0');
const USABLE = []; for (let i = 1; i < 255; i++) USABLE.push(hex2(i));
function build(kind) {
  const nodes = [node(PLACE, 'Place Home', 'companion', 56.0, 10.0)];
  for (const p of USABLE) {
    if (kind === 'free' && p === '77') continue;
    if (kind === 'near' && p === 'fe') continue;
    const lat = kind === 'near' ? 59.0 : kind === 'none' ? 56.009 : 57.0;
    nodes.push(node(key(p, '9'), 'Filler ' + p.toUpperCase(), 'repeater', lat, 10.0));
  }
  if (kind === 'near') nodes.push(node(key('fe', '3'), 'Repeater FE', 'repeater', 56.351, 10.0));
  if (kind === 'free' || kind === 'none') nodes.push(node(key('fe', '4'), 'Second FE', 'repeater', 56.02, 10.0));
  return nodes;
}
const SETS = { free: build('free'), near: build('near'), none: build('none') };
const EMPTY_GRAPH = { nodes: [], edges: [], stats: { total_nodes: 0, total_edges: 0, ambiguous_edges: 0, avg_cluster_size: 1, rejected_edges_geo_far: 0 } };

async function newPage(browser, { phone, dark }, kind) {
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
    : { viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(t => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, dark ? 'dark' : 'light');
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const list = SETS[kind];
  await page.route(/\/api\/nodes\?/, route => {
    const u = new URL(route.request().url());
    const offset = Number(u.searchParams.get('offset') || 0), limit = Number(u.searchParams.get('limit') || 500);
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ nodes: list.slice(offset, offset + limit), total: list.length, counts: {}, limit }) });
  });
  await page.route(/\/api\/analytics\/neighbor-graph/, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(EMPTY_GRAPH) }));
  return { page, ctx, errors };
}

const tapOrClick = (page, phone, sel) => phone ? page.tap(sel) : page.click(sel);

// Cold start from the Analytics page, then a real tap on the tab.
async function open(page, phone, withPlace) {
  await page.goto('about:blank');
  await page.goto(BASE + '/#/analytics' + (withPlace ? '?near=' + PLACE : ''), { waitUntil: 'domcontentloaded' });
  const tab = page.locator('.tab-btn[data-tab="prefix-tool"]');
  await tab.waitFor({ timeout: 20000 });
  await tab.scrollIntoViewIfNeeded();
  if (phone) await tab.tap(); else await tab.click();
  await page.waitForSelector('#ptPlaceStatus p, #ptPlaceStatus [data-pt-free-here]', { timeout: 20000 });
  await page.waitForTimeout(800); // the boot theme refresh redraws the tab once
}
async function generate(page, phone, size) {
  await page.check('input[name="ptGenSize"][value="' + size + '"]');
  const before = await page.locator('#ptGenResult').getAttribute('data-prefix');
  await tapOrClick(page, phone, '#ptGenBtn');
  await page.waitForFunction(() => document.getElementById('ptGenResult').dataset.prefix, null, { timeout: 10000 });
  return page.evaluate(() => ({
    prefix: document.getElementById('ptGenResult').dataset.prefix,
    kind: (document.querySelector('#ptGenResult [data-pt-first-byte]') || {}).dataset?.ptFirstByte || null,
    text: document.getElementById('ptGenResult').textContent.replace(/\s+/g, ' ').trim(),
  }));
}
async function again(page, phone) {
  const old = await page.locator('#ptGenResult').getAttribute('data-prefix');
  for (let i = 0; i < 20; i++) {
    await tapOrClick(page, phone, '#ptRegenBtn');
    const now = await page.locator('#ptGenResult').getAttribute('data-prefix');
    if (now !== old) return now;
  }
  return old;
}
async function check(page, phone, prefix) {
  await page.fill('#ptPrefixInput', prefix);
  await tapOrClick(page, phone, '#ptCheckBtn');
  await page.waitForFunction(p => document.getElementById('ptCheckerResults').dataset.checked === p
    && document.getElementById('ptCheckerResults').childElementCount > 0, prefix);
  return page.evaluate(() => ({
    kinds: [...document.querySelectorAll('#ptCheckerResults [data-pt-first-byte]')].map(e => e.dataset.ptFirstByte),
    text: document.getElementById('ptCheckerResults').textContent.replace(/\s+/g, ' ').trim(),
  }));
}
async function noSideScroll(page) {
  const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth }));
  assert(m.sw <= m.iw, 'sideways scroll ' + m.sw + ' > ' + m.iw);
}

async function run(browser, mode) {
  const { phone, dark } = mode;
  const tag = (phone ? '375x560 touch' : '1280x800') + (dark ? ' dark' : ' light');
  console.log('\n=== ' + tag + ' ===');

  {
    const { page, ctx, errors } = await newPage(browser, mode, 'free');
    await step(tag + ': no place: 2- and 3-byte suggestions take the one free first byte (77) and say so', async () => {
      await open(page, phone, false);
      for (const size of [2, 3]) {
        const g = await generate(page, phone, size);
        assert(g.prefix.slice(0, 2) === '77' && g.prefix.length === size * 2, size + '-byte: ' + g.prefix);
        assert(g.kind === 'free', 'line kind ' + g.kind + ': ' + g.text);
        assert(/first byte 77 is free too/.test(g.text), g.text);
        const seen = new Set([g.prefix]);
        for (let i = 0; i < 6; i++) { const n = await again(page, phone); assert(n.slice(0, 2) === '77', 'try another: ' + n); seen.add(n); }
        assert(seen.size > 1, 'Try another gives another: ' + [...seen]);
      }
      const g1 = await generate(page, phone, 1);
      assert(g1.prefix === '77' && g1.kind === null, '1-byte has no first-byte line: ' + JSON.stringify(g1));
      await noSideScroll(page);
    });
    await step(tag + ': no place: the check says the same line for 2- and 3-byte, none for 1-byte', async () => {
      await open(page, phone, false);
      const free = await check(page, phone, '77AB');
      assert(free.kinds.length === 1 && free.kinds[0] === 'free', JSON.stringify(free));
      const taken = await check(page, phone, 'FE0102');
      assert(taken.kinds[0] === 'taken' && /first byte FE is also used by 2 repeaters/.test(taken.text), taken.text);
      assert(/only they can mistake/.test(taken.text) && /1-byte hashes/.test(taken.text), taken.text);
      const one = await check(page, phone, 'FE');
      assert(one.kinds.length === 0, '1-byte: ' + JSON.stringify(one));
      // a pasted full key: tiers 2 and 3 say it, the key's own first byte excludes itself
      const full = await check(page, phone, key('fe', '4'));
      assert(full.kinds.length === 2 && full.kinds.every(k => k === 'taken'), JSON.stringify(full));
      assert(/also used by 2 repeaters/.test(full.text) === false && /also used by 1 repeater /.test(full.text), full.text);
    });
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  }

  {
    const { page, ctx, errors } = await newPage(browser, mode, 'near');
    await step(tag + ': place: FE is held 39 km away; 2- and 3-byte suggestions never start with FE', async () => {
      await open(page, phone, true);
      for (const size of [2, 3]) {
        const g = await generate(page, phone, size);
        assert(g.prefix.slice(0, 2) !== 'FE' && !['00', 'FF'].includes(g.prefix.slice(0, 2)), g.prefix);
        assert(g.kind === 'free', g.text);
        assert(/free too: no repeater in reach of the place or with no known position/.test(g.text), g.text);
        for (let i = 0; i < 8; i++) { const n = await again(page, phone); assert(n.slice(0, 2) !== 'FE', 'try another: ' + n); }
      }
      await noSideScroll(page);
    });
    await step(tag + ': place: the check of FEA0 says FE is shared and names the nearest repeater; AAA0 is free', async () => {
      await open(page, phone, true);
      const t = await check(page, phone, 'FEA0');
      assert(t.kinds[0] === 'taken' && /first byte FE is also used by 1 repeater in reach \(nearest: Repeater FE\)/.test(t.text), t.text);
      assert(/Within reach \(1\)/.test(t.text) && /39 km/.test(t.text), t.text);
      const f = await check(page, phone, 'AAA0');
      assert(f.kinds[0] === 'free', JSON.stringify(f));
      await noSideScroll(page);
    });
    await step(tag + ': place: a shown suggestion stays over a reach change (#1863)', async () => {
      await open(page, phone, true);
      const g = await generate(page, phone, 2);
      await page.fill('#ptReachInput', '45');
      await page.press('#ptReachInput', 'Enter');
      await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1] || '').get('reach') === '45');
      await page.waitForTimeout(500);
      const now = await page.evaluate(() => document.getElementById('ptGenResult').dataset.prefix);
      assert(now === g.prefix, g.prefix + ' became ' + now);
    });
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  }

  {
    const { page, ctx, errors } = await newPage(browser, mode, 'none');
    await step(tag + ': place with no free first byte: the least shared one (not FE, held twice), said in the line, never an error', async () => {
      await open(page, phone, true);
      for (const size of [2, 3]) {
        const g = await generate(page, phone, size);
        assert(g.prefix.length === size * 2 && g.prefix.slice(0, 2) !== 'FE', g.prefix);
        assert(g.kind === 'taken' && /also used by 1 repeater in reach/.test(g.text) && /No first byte is free here, so this one is among the least shared/.test(g.text), g.text);
        assert(!/No \d-byte prefix is free/.test(g.text), 'an error: ' + g.text);
      }
      const fe = await check(page, phone, 'FE12');
      assert(/also used by 2 repeaters in reach/.test(fe.text) && !/least shared/.test(fe.text), fe.text);
      await noSideScroll(page);
    });
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const mode of [{ phone: false, dark: false }, { phone: false, dark: true }, { phone: true, dark: false }, { phone: true, dark: true }]) await run(browser, mode);
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
