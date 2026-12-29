#!/usr/bin/env node
/**
 * #1861 — at 1280 px "Analytics" sat in the top bar's More menu while a
 * suite waited 15 s to click it in the strip.
 *
 * The bar is right; the suite raced it. The first Priority+ run happens at
 * DOMContentLoaded, before /api/stats has filled the right side of the bar,
 * so a link can be inline at that instant and move into More when the
 * numbers land (they widen .nav-right by ~320 px). A suite that read
 * isVisible() of the strip link first and clicked it after the numbers
 * landed waited on a hidden element. Suites now go through openFromNav
 * (tests/e2e-nav.js); test-nav-click-race-1861.js keeps the racing shape out.
 *
 * Here, on the real page:
 *  1. The race on demand: the numbers are held back and released between the
 *     isVisible() and the click. The old way times out (the CI failure);
 *     openFromNav opens the page.
 *  2. Never stuck: with the web font and style.css held back and the stats
 *     released late with large numbers, at 1024, 1280 and 1440 px in light
 *     and dark, the settled bar equals a fresh measurement, the strip does
 *     not run past its box and every link is in the strip or in More.
 *  3. Ticking numbers of the same length move nothing in the bar.
 *  4. Tab walks the strip's visible links and then More, never a hidden link.
 *  5. 768 px keeps the 5 primary links + More; 375x560 has no More.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1861-nav-late-stats-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { openFromNav } = require('./tests/e2e-nav');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const BIG = { totalPackets: 123456789, totalNodes: 123456, totalObservers: 12345 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A context whose /api/stats waits for release(), answered with large numbers,
// and optionally whose web font and style.css are held back.
async function newPage(browser, { width, height = 800, theme = 'light', slowAssets = false, touch = false }) {
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  let release;
  const gate = new Promise(r => { release = r; });
  await ctx.route(/\/api\/stats(\?|$)/, async (r) => {
    const res = await r.fetch();
    const json = Object.assign(await res.json(), BIG);
    await gate;
    r.fulfill({ response: res, json }).catch(() => {});
  });
  if (slowAssets) {
    await ctx.route(/\/fonts\/.*\.woff2/, async r => { await new Promise(x => setTimeout(x, 1200)); r.continue().catch(() => {}); });
    await ctx.route(/\/style\.css/, async r => { await new Promise(x => setTimeout(x, 600)); r.continue().catch(() => {}); });
  }
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, theme);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors, release };
}

const overflowSet = page => page.evaluate(() =>
  [...document.querySelectorAll('.nav-links > .nav-link.is-overflow')].map(a => a.dataset.route).join(','));
const statsIn = page => page.waitForFunction(() => /pkts/.test(document.getElementById('navStats').textContent));
// Two frames: the ResizeObserver's scheduled Priority+ run has happened.
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
// The strip and More hold every link, the strip fits its box, and no visible
// link reaches under More or the right side.
const layout = page => page.evaluate(() => {
  const strip = document.querySelector('.nav-links');
  const links = [...strip.children].filter(a => a.classList.contains('nav-link'));
  const vis = links.filter(a => !a.classList.contains('is-overflow'));
  const inMore = [...document.querySelectorAll('#navMoreMenu .nav-link')].map(a => a.getAttribute('href'));
  const hidden = links.filter(a => a.classList.contains('is-overflow')).map(a => a.getAttribute('href'));
  const more = document.querySelector('.nav-more-wrap');
  const moreShown = !more.classList.contains('is-hidden');
  const limit = moreShown ? more.getBoundingClientRect().left : document.querySelector('.nav-right').getBoundingClientRect().left;
  const maxRight = Math.max(0, ...vis.map(a => a.getBoundingClientRect().right));
  return {
    contained: strip.scrollWidth <= strip.clientWidth + 1,
    clear: maxRight <= limit + 1, maxRight, limit,
    mirrored: JSON.stringify(inMore) === JSON.stringify(hidden),
    moreShown, hidden: hidden.length,
    rects: vis.map(a => { const r = a.getBoundingClientRect(); return [a.dataset.route, Math.round(r.left * 10), Math.round(r.width * 10)]; }),
    rightW: document.querySelector('.nav-right').scrollWidth,
  };
});

// A Page for openFromNav (or the old inline pick) whose first isVisible() of
// the strip link answers from BEFORE the numbers, then releases them and
// waits until the link has moved into More: the CI failure, on demand.
function racingPage(page, release, route) {
  let raced = false;
  return {
    waitForSelector: (...a) => page.waitForSelector(...a),
    evaluate: (...a) => page.evaluate(...a),
    waitForFunction: (...a) => page.waitForFunction(...a),
    click: (...a) => page.click(...a),
    keyboard: page.keyboard,
    async isVisible(sel) {
      const v = await page.isVisible(sel);
      if (!raced && sel.indexOf('.nav-links a[data-route=') === 0) {
        raced = true;
        release();
        await page.waitForFunction(r => document.querySelector('.nav-links a[data-route="' + r + '"]').classList.contains('is-overflow'), route);
      }
      return v;
    },
  };
}

// Load /#/home with the numbers held; the route that is inline now and moves
// into More once they land. Picked from the page, so a font that is a few px
// wider or narrower on another machine cannot make the case vacuous.
async function movingRoute(browser) {
  const { ctx, page, release } = await newPage(browser, { width: 1280 });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#navMoreBtn', { state: 'attached' });
  await frames(page);
  const before = (await overflowSet(page)).split(',');
  release();
  await statsIn(page);
  await frames(page);
  const after = (await overflowSet(page)).split(',');
  await ctx.close();
  const moved = after.filter(r => r && before.indexOf(r) < 0);
  assert(moved.length > 0, `no link moved into More when the numbers landed (before ${before}, after ${after})`);
  return moved.indexOf('analytics') >= 0 ? 'analytics' : moved[0];
}

async function raceCase(browser) {
  const route = await movingRoute(browser);
  // Control: the pick the racing suites made. Same race, it waits on a hidden link.
  {
    const { ctx, page, release } = await newPage(browser, { width: 1280 });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    const p = racingPage(page, release, route);
    await p.waitForSelector('#navMoreBtn', { state: 'attached' });
    const sel = '.nav-links a[data-route="' + route + '"]';
    let err = null;
    try {
      if (await p.isVisible(sel)) await page.click(sel, { timeout: 2000 });
      else throw new Error('the race did not start: the link was not inline before the numbers');
    } catch (e) { err = e; }
    assert(err && /Timeout/.test(err.message), 'the old inline pick did not wait on the hidden link: ' + (err && err.message));
    await ctx.close();
  }
  const { ctx, page, release, errors } = await newPage(browser, { width: 1280 });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await openFromNav(racingPage(page, release, route), route);
  const hash = await page.evaluate(() => location.hash);
  assert(hash === '#/' + route || hash.startsWith('#/' + route + '?'), `openFromNav ended on ${hash}, not #/${route}`);
  assert(await page.evaluate(r => document.querySelector('.nav-links a[data-route="' + r + '"]').classList.contains('is-overflow'), route),
    'the race did not happen: the link was not in More at the end');
  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  await ctx.close();
}

async function settledCase(browser, width, theme) {
  const { ctx, page, release, errors } = await newPage(browser, { width, theme, slowAssets: true });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#navMoreBtn', { state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  release();
  await statsIn(page);
  await frames(page);
  const settled = await overflowSet(page);
  const l = await layout(page);
  assert(l.contained && l.clear, `the strip runs past its box: ${JSON.stringify({ contained: l.contained, maxRight: l.maxRight, limit: l.limit })}`);
  assert(l.mirrored, 'More does not hold exactly the hidden links');
  assert(l.moreShown === (l.hidden > 0), `More shown=${l.moreShown} with ${l.hidden} hidden links`);
  // A fresh measurement (the resize path) of the same, now quiet, page.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await frames(page);
  const fresh = await overflowSet(page);
  assert(fresh === settled, `the settled bar is stale: settled [${settled}], measured again [${fresh}]`);
  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  await ctx.close();
}

async function tickCase(browser) {
  const { ctx, page, release } = await newPage(browser, { width: 1280 });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  release();
  await statsIn(page);
  await frames(page);
  const before = await layout(page);
  const set0 = await overflowSet(page);
  // New numbers of the same length, as a tick between two stats polls.
  await page.evaluate(() => {
    document.querySelectorAll('#navStats .stat-val').forEach((s) => {
      s.textContent = s.textContent.replace(/\d/g, d => String((+d + 7) % 10));
    });
  });
  await frames(page);
  await frames(page);
  const after = await layout(page);
  assert(after.rightW === before.rightW, `the right side changed width: ${before.rightW} -> ${after.rightW}`);
  assert(JSON.stringify(after.rects) === JSON.stringify(before.rects), 'a link moved when the numbers ticked');
  assert(await overflowSet(page) === set0, 'the More menu changed when the numbers ticked');
  await ctx.close();
}

async function keyboardCase(browser) {
  const { ctx, page, release } = await newPage(browser, { width: 1280 });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  release();
  await statsIn(page);
  await frames(page);
  const visible = await page.evaluate(() =>
    [...document.querySelectorAll('.nav-links > .nav-link:not(.is-overflow)')].map(a => a.getAttribute('href')).sort());
  await page.focus('.nav-brand');
  const seen = [];
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press('Tab');
    const f = await page.evaluate(() => {
      const a = document.activeElement;
      return { id: a.id, href: a.getAttribute('href'), nav: !!a.closest('.nav-links'), hidden: a.classList.contains('is-overflow') };
    });
    if (f.id === 'navMoreBtn') break;
    assert(!f.hidden, 'Tab reached a link hidden in the strip: ' + f.href);
    if (f.nav) seen.push(f.href);
  }
  assert(JSON.stringify(seen.slice().sort()) === JSON.stringify(visible),
    `Tab did not walk the visible links once each before More: ${seen.join(' ')}`);
  await ctx.close();
}

async function narrowCases(browser) {
  {
    const { ctx, page, release } = await newPage(browser, { width: 768 });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    release();
    await statsIn(page).catch(() => {}); // the stats are hidden below 1101 px
    await frames(page);
    const inline = await page.evaluate(() =>
      [...document.querySelectorAll('.nav-links > .nav-link:not(.is-overflow)')].map(a => a.dataset.route).sort().join(','));
    assert(inline === 'home,live,map,nodes,packets', '768 px strip: ' + inline);
    const l = await layout(page);
    assert(l.contained && l.moreShown && l.mirrored, '768 px: ' + JSON.stringify({ contained: l.contained, moreShown: l.moreShown }));
    await ctx.close();
  }
  {
    const { ctx, page, release } = await newPage(browser, { width: 375, height: 560, touch: true });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    release();
    await frames(page);
    const r = await page.evaluate(() => ({
      over: document.querySelectorAll('.nav-links > .nav-link.is-overflow').length,
      moreHidden: document.querySelector('.nav-more-wrap').classList.contains('is-hidden'),
      sw: document.documentElement.scrollWidth,
    }));
    assert(r.over === 0 && r.moreHidden, '375 px: ' + JSON.stringify(r));
    assert(r.sw <= 376, '375 px scrolls sideways: ' + r.sw);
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
      console.error('test-issue-1861-nav-late-stats-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1861-nav-late-stats-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  await step('1280x800: a link that moves into More between isVisible() and the click — the old pick waits on it, openFromNav opens the page', () => raceCase(browser));
  for (const w of [1024, 1280, 1440]) {
    for (const theme of ['light', 'dark']) {
      await step(`${w}x800 ${theme}: late font, style sheet and large numbers — the settled bar equals a fresh measurement`, () => settledCase(browser, w, theme));
    }
  }
  await step('1280x800: numbers of the same length tick — nothing in the bar moves', () => tickCase(browser));
  await step('1280x800: Tab walks the visible links once each, then More', () => keyboardCase(browser));
  await step('768x800 keeps the 5 primary links + More; 375x560 has no More', () => narrowCases(browser));

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-1861-nav-late-stats-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-1861-nav-late-stats-e2e.js: PASS');
})();
