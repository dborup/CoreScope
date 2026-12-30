#!/usr/bin/env node
/**
 * #1982 — at about 1280 px "More ▾" lay on top of "Analytics", and
 * "Analytics" reached under the packet counter, until the window was resized.
 *
 * The top bar is fitted by applyNavPriority (public/app.js). It ran on a
 * resize, a route change, the fonts, a stats update and a change of the right
 * side's width, but not when any other part of the bar changed width. An
 * operator logo (branding.logoUrl from /api/config/theme) is an <img> that
 * is 0 px wide until its image loads: measured at 1280 px, the last run came
 * at 358 ms with the brand at 0 px, the image grew it to 144 px at 2843 ms,
 * and nothing fitted the bar again.
 *
 * Here, cold on the issue's page #/analytics?tab=automatic-senders, every
 * late part is held back and released one at a time: the client config (it
 * adds the Coverage link), the stats, a counter that grows by a digit, the
 * theme (it swaps the logo in) and last the logo's image (200x36). After
 * each release, from the second frame on and for 20 frames, no two parts of
 * the bar overlap, the strip ends before More / the right side and the
 * active page is inline. At the end the bar equals a fresh measurement, it
 * stays quiet (no fit for 30 frames), a counter tick of the same width costs
 * no fit and a digit more costs one. At 375x560 (touch) the same releases
 * leave the phone bar without More, overlap or sideways scroll. At 1101 px
 * the bar is at the #1311/#1391 floor once the stats are in (only primary
 * links and the active page left, and they do not fit even measured afresh),
 * so there this suite checks that the bar is not stale and does not loop.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1982-nav-late-width-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PAGE = '/#/analytics?tab=automatic-senders';
const LOGO = '/img/test-logo-1982.svg';
// 400x72, so the nav draws it 200x36 (img.brand-logo: height 36, width
// auto, max-width 200): the widest logo the bar allows.
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="72" viewBox="0 0 400 72">' +
  '<rect width="400" height="72" fill="#4a9eff"/></svg>';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A held response: the route waits until release() and then answers.
function gate() { let release; const p = new Promise(r => { release = r; }); return { p, release }; }

async function newPage(browser, { width, height, touch = false }) {
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  const g = { config: gate(), stats: gate(), theme: gate(), logo: gate() };
  const patched = (re, gt, patch) => ctx.route(re, async (r) => {
    const res = await r.fetch();
    const json = patch(await res.json());
    await gt.p;
    r.fulfill({ response: res, json }).catch(() => {});
  });
  await patched(/\/api\/config\/client(\?|$)/, g.config, j => Object.assign(j, { clientRxCoverage: true }));
  await patched(/\/api\/stats(\?|$)/, g.stats, j => Object.assign(j, { totalPackets: 23456, totalNodes: 2345, totalObservers: 45 }));
  await patched(/\/api\/config\/theme(\?|$)/, g.theme, j => Object.assign(j, { branding: Object.assign({}, j.branding, { logoUrl: LOGO }) }));
  await ctx.route(u => u.pathname === LOGO, async (r) => {
    await g.logo.p;
    r.fulfill({ status: 200, contentType: 'image/svg+xml', body: LOGO_SVG }).catch(() => {});
  });
  // Count the fitting runs: the one rAF callback that calls applyNavPriority.
  await ctx.addInitScript(() => {
    window.__navRuns = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = function (fn) {
      if (typeof fn === 'function' && /applyNavPriority\(\)/.test(String(fn))) {
        return raf(function (t) { window.__navRuns++; return fn(t); });
      }
      return raf(fn);
    };
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors, g };
}

const frames = (page, n) => page.evaluate(k => new Promise(r => {
  let i = 0; (function f() { if (++i > k) r(); else requestAnimationFrame(f); })();
}), n);

// One look at the bar: overlapping pairs of its parts, whether the strip ends
// before More (or the right side) and whether the active link is inline.
function inspectBar() {
  const name = e => e.dataset.route || e.id || String(e.className).split(' ')[0];
  const w = e => e.getBoundingClientRect().width > 0;
  const brand = document.querySelector('.nav-brand');
  const links = [...document.querySelectorAll('.nav-links > .nav-link')];
  const vis = links.filter(a => !a.classList.contains('is-overflow') && w(a));
  const more = document.querySelector('.nav-more-wrap');
  const moreShown = !more.classList.contains('is-hidden') && w(more);
  const right = [...document.querySelectorAll('.nav-right > *')].filter(w);
  const parts = [brand].concat(vis, moreShown ? [more] : [], right).filter(w);
  const pairs = [];
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const a = parts[i].getBoundingClientRect(), b = parts[j].getBoundingClientRect();
    if (a.left < b.right - 0.5 && b.left < a.right - 0.5) pairs.push(name(parts[i]) + '/' + name(parts[j]));
  }
  const limit = (moreShown ? more : document.querySelector('.nav-right')).getBoundingClientRect().left;
  const end = Math.max(0, ...vis.map(a => a.getBoundingClientRect().right));
  const active = links.find(a => a.classList.contains('active'));
  return {
    // Inline links the fit may still move into More. 0 = only the primary
    // links and the active page are left: the #1311/#1391 floor.
    droppable: vis.filter(a => a.dataset.priority !== 'high' && !a.classList.contains('active')).length,
    pairs, end: Math.round(end), limit: Math.round(limit), clear: end <= limit + 1,
    activeInline: !active || (!active.classList.contains('is-overflow') && w(active)),
    moreShown, overflow: links.filter(a => a.classList.contains('is-overflow')).map(name).join(','),
    brandW: Math.round(brand.getBoundingClientRect().width),
    sideways: document.documentElement.scrollWidth > window.innerWidth,
  };
}

// From the second frame after a change, 20 frames in a row: every frame clean.
// Desktop: no overlap, the strip ends before More, the active page inline;
// except where only primary links and the active page are left (the
// #1311/#1391 floor: at 1101-1150 px on Analytics they do not fit even when
// measured afresh; no trigger can change that, see the PR). Those frames are
// counted in floorFrames and must still not be stale (checked at the end).
// Phone: no More, no overlap, no sideways scroll (the links are in the drawer).
const floorFrames = {};
async function cleanFromNextFrame(page, label, phone) {
  await frames(page, 2);
  const res = await page.evaluate(({ src, n, phone }) => new Promise((resolve) => {
    const inspect = new Function('return (' + src + ')()');
    const out = []; let i = 0, floor = 0;
    (function f() {
      const s = inspect();
      const clean = s.pairs.length === 0 && s.clear && s.activeInline;
      const atFloor = !clean && s.droppable === 0 && s.activeInline;
      const ok = phone ? s.pairs.length === 0 && !s.moreShown && !s.sideways : clean || atFloor;
      if (!ok) out.push({ frame: i, s });
      if (!phone && atFloor) floor++;
      if (++i < n) requestAnimationFrame(f); else resolve({ out, floor });
    })();
  }), { src: inspectBar.toString(), n: 20, phone: !!phone });
  const w = page.viewportSize().width;
  if (res.floor) floorFrames[w] = (floorFrames[w] || 0) + res.floor;
  assert(res.out.length === 0, label + ': ' + res.out.length + ' bad frame(s), first ' + JSON.stringify(res.out[0]));
}

const runs = page => page.evaluate(() => window.__navRuns);
const bar = page => page.evaluate(inspectBar);

// Releases each late part in turn and checks the bar after every one.
async function releaseAll(page, g, phone) {
  await page.goto(BASE + PAGE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#navMoreBtn', { state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await cleanFromNextFrame(page, 'cold', phone);

  g.config.release();
  await page.waitForSelector('.nav-links > [data-route="rx-coverage"]', { state: 'attached' });
  await cleanFromNextFrame(page, 'late config (Coverage link)', phone);

  g.stats.release();
  await page.waitForFunction(() => /pkts/.test(document.getElementById('navStats').textContent));
  await cleanFromNextFrame(page, 'late counter', phone);

  // One more digit, written as updateNavStats writes it but with no other
  // call: only the counter's width changes.
  await page.evaluate(() => { document.querySelector('#navStats .stat-val').textContent = '234567'; });
  await cleanFromNextFrame(page, 'counter + 1 digit', phone);

  g.theme.release();
  await page.waitForSelector('.nav-brand img.brand-logo', { state: 'attached' });
  await cleanFromNextFrame(page, 'theme (logo swapped in, image not loaded)', phone);

  g.logo.release();
  await page.waitForFunction(() => { const i = document.querySelector('.nav-brand img.brand-logo'); return i && i.complete && i.naturalWidth > 0; });
  await cleanFromNextFrame(page, 'logo image loaded', phone);
}

async function desktopCase(browser, width) {
  const { ctx, page, errors, g } = await newPage(browser, { width, height: 800 });
  try {
    await releaseAll(page, g, false);
    const settled = await bar(page);
    assert(Math.abs(settled.brandW - 200) <= 2, 'the logo is drawn ' + settled.brandW + ' px wide, not 200');
    // Quiet: nothing fits the bar again without a change.
    const r0 = await runs(page);
    await frames(page, 30);
    assert((await runs(page)) === r0, 'the bar kept fitting itself with nothing changing: ' + ((await runs(page)) - r0) + ' runs');
    // Equal to a fresh measurement (the resize path).
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await frames(page, 2);
    const fresh = await bar(page);
    assert(fresh.overflow === settled.overflow, 'settled [' + settled.overflow + '] but a fresh fit gives [' + fresh.overflow + ']');
    // A counter tick of the same width costs no run; a digit more costs one.
    const r1 = await runs(page);
    for (let i = 0; i < 30; i++) {
      await page.evaluate(k => { document.querySelector('#navStats .stat-val').textContent = String(234500 + k); }, i);
      await frames(page, 1);
    }
    assert((await runs(page)) === r1, 'same-width counter ticks ran the fit ' + ((await runs(page)) - r1) + ' times');
    await page.evaluate(() => { document.querySelector('#navStats .stat-val').textContent = '1234567'; });
    await cleanFromNextFrame(page, 'counter + 1 more digit');
    const d = (await runs(page)) - r1;
    assert(d >= 1 && d <= 2, 'a wider counter ran the fit ' + d + ' times (want 1, at most 2)');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

async function phoneCase(browser) {
  const { ctx, page, errors, g } = await newPage(browser, { width: 375, height: 560, touch: true });
  try {
    await releaseAll(page, g, true);
    const r0 = await runs(page);
    await frames(page, 30);
    assert((await runs(page)) === r0, 'the phone bar kept fitting itself: ' + ((await runs(page)) - r0) + ' runs');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

(async () => {
  console.log('test-issue-1982-nav-late-width-e2e.js');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const width of [1101, 1280, 1366, 1440, 1920]) {
      await step(width + 'x800 ' + PAGE + ': late config, counter, digit, theme and logo — the bar is fitted after each', () => desktopCase(browser, width));
    }
    await step('375x560 touch: the same releases leave the phone bar clean and quiet', () => phoneCase(browser));
  } finally { await browser.close(); }
  if (Object.keys(floorFrames).length) console.log('  (frames at the #1311/#1391 floor, by width: ' + JSON.stringify(floorFrames) + ')');
  console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
