#!/usr/bin/env node
/**
 * #1958 — text fields under 16 px make iOS Safari zoom the page in (and it
 * stays zoomed). Chromium cannot show that zoom, so this suite measures what
 * iOS reacts to: the computed font size of every visible text, number and
 * search field and select.
 *
 *   1. Prefix Tool at 375x560 and 360x640, light and dark, cold start and a
 *      real tap on the tab: every visible field is >= 16 px, a real tap into
 *      each keeps the page without sideways scroll, and the Place card's
 *      fields stay inside the screen.
 *   2. Every other page at 375x560 touch: no visible field under 16 px, no
 *      sideways scroll, no field outside the screen.
 *   3. The viewport tag does not lock the zoom.
 *   4. A computer (1280x800, mouse): the look is unchanged - the sizes are
 *      the ones the page had before (a fixed list).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1958-field-zoom-e2e.js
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

// Every visible text-like field and select, with its computed size.
function readFields() {
  const skip = ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'hidden', 'image'];
  const out = [];
  document.querySelectorAll('input,select,textarea').forEach(e => {
    const t = (e.type || '').toLowerCase();
    if (skip.includes(t)) return;
    const cs = getComputedStyle(e), r = e.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || (r.width === 0 && r.height === 0)) return;
    out.push({
      name: (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : '') + ' <' + e.tagName.toLowerCase() + (t ? ' ' + t : '') + '>',
      size: parseFloat(cs.fontSize), left: r.left, right: r.right,
    });
  });
  return { fields: out, sw: document.documentElement.scrollWidth, iw: window.innerWidth };
}
function small(m) { return m.fields.filter(f => f.size < 16).map(f => f.name + ' ' + f.size + 'px'); }

async function newCtx(browser, w, h, phone, dark) {
  const ctx = await browser.newContext(phone
    ? { viewport: { width: w, height: h }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
    : { viewport: { width: w, height: h } });
  await ctx.addInitScript(t => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, dark ? 'dark' : 'light');
  return ctx;
}

const OTHER_PAGES = [
  'home', 'packets', 'map', 'live', 'channels', 'nodes', 'observers', 'perf', 'regions', 'tools', 'audio-lab',
  'analytics?tab=overview', 'analytics?tab=collisions', 'analytics?tab=rf', 'analytics?tab=topology',
  'analytics?tab=channels', 'analytics?tab=hash-sizes', 'analytics?tab=neighbor-graph',
  'analytics?tab=distance', 'analytics?tab=nodes', 'analytics?tab=roles', 'analytics?tab=prefix-tool',
  'compare', 'path-inspector', 'reach-rank', 'traces', 'wire', 'ping-scores', 'rx-coverage', 'privacy', 'account',
  'node-owners-tool', 'antenna-claims-tool', 'badges-tool', 'gps-sanity-tool', 'network-digest-tool', 'new-nodes-tool',
  'node-changes-tool', 'observer-neighbors-tool', 'position-gaps-tool',
];

// What a computer showed before this change (computed px), keyed by selector.
const DESKTOP = {
  'analytics?tab=prefix-tool': { '#analyticsTimeWindow': 13, '#ptPrefixInput': 15.56, '#ptPlaceInput': 15.56, '#ptReachInput': 15.56 },
  'nodes': { '#nodeSearch': 13, '#nodeLastHeard': 13 },
  'reach-rank': { '#rrSearch': 14 },
  'perf': { '#wsHistoryRange': 13 },
  'audio-lab': { '#alabVoice': 12 },
  'analytics?tab=neighbor-graph': { '#ngConfidence': 12 },
};

async function prefixTool(browser, w, h, dark) {
  const tag = w + 'x' + h + (dark ? ' dark' : ' light');
  const ctx = await newCtx(browser, w, h, true, dark);
  const page = await ctx.newPage();
  await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
  const tab = page.locator('.tab-btn[data-tab="prefix-tool"]');
  await tab.waitFor({ timeout: 20000 });
  await tab.scrollIntoViewIfNeeded();
  await tab.tap();
  await page.waitForSelector('#ptPlaceInput', { timeout: 20000 });
  await page.waitForTimeout(1500); // the boot theme refresh redraws the tab once
  await step(tag + ': Prefix Tool fields are at least 16 px, none outside the screen', async () => {
    const m = await page.evaluate(readFields);
    for (const id of ['#ptPlaceInput', '#ptReachInput', '#ptPrefixInput', '#analyticsTimeWindow']) {
      assert(m.fields.some(f => f.name.startsWith(id)), id + ' not found');
    }
    assert(small(m).length === 0, 'under 16 px: ' + small(m).join(', '));
    const out = m.fields.filter(f => f.left < -0.5 || f.right > m.iw + 0.5);
    assert(out.length === 0, 'outside the screen: ' + out.map(f => f.name).join(', '));
    assert(m.sw <= m.iw, 'sideways scroll ' + m.sw + ' > ' + m.iw);
  });
  // At 360 px the pair already wrapped before this change (card 334 px: 200 + 12 + 98 > 334 less padding).
  if (w === 375) await step(tag + ': Node and Reach stay on one row (the 16 px floor does not wrap them)', async () => {
    const m = await page.evaluate(() => {
      const a = document.getElementById('ptPlaceInput').getBoundingClientRect(), b = document.getElementById('ptReachInput').getBoundingClientRect();
      return { dy: Math.abs(a.top - b.top), right: b.right, iw: innerWidth };
    });
    assert(m.dy < 2 && m.right <= m.iw, JSON.stringify(m));
  });
  await step(tag + ': a real tap into each field keeps the page without sideways scroll', async () => {
    for (const id of ['#ptPlaceInput', '#ptReachInput', '#ptPrefixInput']) {
      await page.tap(id); // Playwright scrolls it into view first
      const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth,
        scale: window.visualViewport ? window.visualViewport.scale : 1, focus: document.activeElement && document.activeElement.id }));
      assert(m.focus === id.slice(1), 'focus on ' + m.focus);
      assert(m.sw <= m.iw && m.scale === 1, id + ': ' + JSON.stringify(m));
    }
  });
  await ctx.close();
}

async function otherPages(browser, w, h) {
  const ctx = await newCtx(browser, w, h, true, false);
  for (const r of OTHER_PAGES) {
    const page = await ctx.newPage();
    await step(w + 'x' + h + ' touch #/' + r + ': fields >= 16 px, no sideways scroll', async () => {
      await page.goto(BASE + '/#/' + r, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2000);
      const m = await page.evaluate(readFields);
      assert(small(m).length === 0, 'under 16 px: ' + small(m).join(', '));
      const out = m.fields.filter(f => f.left < -0.5 || f.right > m.iw + 0.5);
      assert(out.length === 0, 'outside the screen: ' + out.map(f => f.name).join(', '));
      assert(m.sw <= m.iw, 'sideways scroll ' + m.sw + ' > ' + m.iw);
    });
    await page.close();
  }
  await ctx.close();
}

async function viewportTag(browser) {
  const ctx = await newCtx(browser, 375, 560, true, false);
  const page = await ctx.newPage();
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await step('the viewport tag does not lock the zoom', async () => {
    const c = await page.evaluate(() => document.querySelector('meta[name="viewport"]').content);
    assert(!/maximum-scale|user-scalable/i.test(c), c);
  });
  await ctx.close();
}

async function desktop(browser) {
  const ctx = await newCtx(browser, 1280, 800, false, false);
  for (const r of Object.keys(DESKTOP)) {
    const page = await ctx.newPage();
    await step('1280x800 mouse #/' + r + ': field sizes unchanged', async () => {
      await page.goto(BASE + '/#/' + r, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2000);
      const m = await page.evaluate(readFields);
      for (const [id, px] of Object.entries(DESKTOP[r])) {
        const f = m.fields.find(x => x.name.startsWith(id));
        assert(f, id + ' not found');
        assert(Math.abs(f.size - px) < 0.05, id + ' is ' + f.size + 'px, was ' + px + 'px');
      }
    });
    await page.close();
  }
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const [w, h] of [[375, 560], [360, 640]]) for (const dark of [false, true]) await prefixTool(browser, w, h, dark);
  await otherPages(browser, 375, 560);
  await viewportTag(browser);
  await desktop(browser);
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
