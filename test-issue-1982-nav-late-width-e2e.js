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
 * leave the phone bar without More, overlap or sideways scroll.
 *
 * Review of PR #1988: at 1101-1250 px only the primary links and the active
 * page were left and they still ran under More and the counter, also when
 * fitted afresh. The fit now hides the counter (.sr-only) when that floor is
 * reached and the bar still does not fit. Swept here at 1101-1270 px, up and
 * down, on #/analytics and #/tools/badges with a six-digit counter, the
 * widest logo the bar allows (200 px) and a wide font (DejaVu Sans, ~9 %
 * wider than the default here): from the second frame after each width no
 * overlap and the strip inside its box, then no fit for 30 frames; the
 * counter hidden only where the bar does not fit with it. At 1280, 1366,
 * 1440 and 1920 px with an operator-sized logo (144 px, as on the real data
 * of the review) the counter is there on both routes. The counter keeps its
 * text in the accessibility tree while hidden and is no live region, so its
 * return announces nothing.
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
  // The counter hidden by the fit (.sr-only, a clipped 1x1 box) is not drawn.
  const right = [...document.querySelectorAll('.nav-right > *')].filter(e => w(e) && !e.classList.contains('sr-only'));
  const parts = [brand].concat(vis, moreShown ? [more] : [], right).filter(w);
  const pairs = [];
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const a = parts[i].getBoundingClientRect(), b = parts[j].getBoundingClientRect();
    if (a.left < b.right - 0.5 && b.left < a.right - 0.5) pairs.push(name(parts[i]) + '/' + name(parts[j]));
  }
  const limit = (moreShown ? more : document.querySelector('.nav-right')).getBoundingClientRect().left;
  const end = Math.max(0, ...vis.map(a => a.getBoundingClientRect().right));
  const active = links.find(a => a.classList.contains('active'));
  const strip = document.querySelector('.nav-links');
  return {
    // Inline links the fit may still move into More. 0 = only the primary
    // links and the active page are left: the #1311/#1391 floor.
    droppable: vis.filter(a => a.dataset.priority !== 'high' && !a.classList.contains('active')).length,
    pairs, end: Math.round(end), limit: Math.round(limit), clear: end <= limit + 1,
    // The fit's own contract: the strip is no wider than the box it got.
    contained: strip.scrollWidth <= strip.clientWidth + 1,
    counterHidden: document.getElementById('navStats').classList.contains('sr-only'),
    activeInline: !active || (!active.classList.contains('is-overflow') && w(active)),
    moreShown, overflow: links.filter(a => a.classList.contains('is-overflow')).map(name).join(','),
    brandW: Math.round(brand.getBoundingClientRect().width),
    sideways: document.documentElement.scrollWidth > window.innerWidth,
  };
}

// From the second frame after a change, n frames in a row: every frame clean.
// Desktop: no overlap, the strip ends before More and inside its box, the
// active page inline. No exception at the #1311/#1391 floor any more: there
// the counter gives way (#1982 review). Phone: no More, no overlap, no
// sideways scroll (the links are in the drawer). With quiet, no fit may run
// in those frames either.
async function cleanFromNextFrame(page, label, phone, opts) {
  opts = opts || {};
  await frames(page, 2);
  const res = await page.evaluate(({ src, n, phone }) => new Promise((resolve) => {
    const inspect = new Function('return (' + src + ')()');
    const out = []; let i = 0; const r0 = window.__navRuns;
    (function f() {
      const s = inspect();
      const ok = phone ? s.pairs.length === 0 && !s.moreShown && !s.sideways
        : s.pairs.length === 0 && s.clear && s.contained && s.activeInline;
      if (!ok) out.push({ frame: i, s });
      if (++i < n) requestAnimationFrame(f); else resolve({ out, runs: window.__navRuns - r0, last: s });
    })();
  }), { src: inspectBar.toString(), n: opts.frames || 20, phone: !!phone });
  assert(res.out.length === 0, label + ': ' + res.out.length + ' bad frame(s), first ' + JSON.stringify(res.out[0]));
  if (opts.quiet) assert(res.runs === 0, label + ': the bar fitted itself ' + res.runs + ' time(s) in ' + (opts.frames || 20) + ' frames with nothing changing');
  return res.last;
}

// Where the counter is hidden, would the bar have fitted with it? Shown,
// measured and hidden again in one task, so nothing is painted and no
// ResizeObserver sees it.
function counterWouldFit() {
  const st = document.getElementById('navStats');
  if (!st.classList.contains('sr-only')) return null;
  const strip = document.querySelector('.nav-links');
  st.classList.remove('sr-only');
  const fits = strip.scrollWidth <= strip.clientWidth + 1;
  st.classList.add('sr-only');
  return fits;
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
    // A hidden counter is out of the row, so its width moves nothing; the
    // real stats update calls the fit itself (updateNavStats → navPriorityFn).
    if (fresh.counterHidden) assert(d === 0, 'a wider hidden counter ran the fit ' + d + ' times');
    else assert(d >= 1 && d <= 2, 'a wider counter ran the fit ' + d + ' times (want 1, at most 2)');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

// #1982 review: a six-digit counter, a logo and a wide font. /api/stats is
// answered once and later polls are held, so no stats update lands inside
// the quiet windows (each would run the fit, as it should).
const WIDE_FONT = 'DejaVu Sans, Verdana, sans-serif';
async function sweepPage(browser, route, width, logoW) {
  const ctx = await browser.newContext({ viewport: { width, height: 800 } });
  const origin = new URL(BASE).origin;
  await ctx.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  let statsServed = false;
  await ctx.route(/\/api\/stats(\?|$)/, async (r) => {
    if (statsServed) return; // held: the fit is not re-run by a poll mid-check
    statsServed = true;
    const res = await r.fetch();
    r.fulfill({ response: res, json: Object.assign(await res.json(), { totalPackets: 234567, totalNodes: 2345, totalObservers: 45 }) }).catch(() => {});
  });
  await ctx.route(/\/api\/config\/theme(\?|$)/, async (r) => {
    const res = await r.fetch();
    const j = await res.json();
    j.branding = Object.assign({}, j.branding, { logoUrl: LOGO });
    j.theme = Object.assign({}, j.theme, { font: WIDE_FONT });
    r.fulfill({ response: res, json: j }).catch(() => {});
  });
  const svg = LOGO_SVG.replace(/400/g, String(logoW * 2));
  await ctx.route(u => u.pathname === LOGO, r => r.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg }).catch(() => {}));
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
  await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => /234567/.test(document.getElementById('navStats').textContent));
  await page.waitForFunction(() => { const i = document.querySelector('.nav-brand img.brand-logo'); return i && i.complete && i.naturalWidth > 0; });
  await page.evaluate(() => document.fonts.ready);
  // The font and the logo are what the review asked for, not the defaults.
  const look = await page.evaluate(() => ({
    font: getComputedStyle(document.querySelector('.nav-link')).fontFamily,
    brandW: Math.round(document.querySelector('.nav-brand').getBoundingClientRect().width),
  }));
  assert(/DejaVu Sans/.test(look.font), 'the wide font is not applied: ' + look.font);
  assert(Math.abs(look.brandW - logoW) <= 2, 'the logo is drawn ' + look.brandW + ' px wide, not ' + logoW);
  return { ctx, page, errors, serveStatsOnce: () => { statsServed = false; } };
}

// A new width, then settled: .nav-link has `transition: all .15s` and its
// padding and font size follow the viewport (clamp with vw), so the links
// grow for about 150 ms after a resize and the fit follows each step (the
// #1982 observer; measured: 4 runs from 1280 to 1366 px). Settled = no CSS
// transition left in the bar.
async function setWidth(page, width) {
  await page.setViewportSize({ width, height: 800 });
  await page.waitForFunction(w => window.innerWidth === w, width);
  await page.waitForFunction(() => document.querySelector('.top-nav').getAnimations({ subtree: true })
    .every(a => !(a instanceof CSSTransition)));
}

// 1101-1270 px in 10 px steps up, then in 20 px steps down between them:
// from the second frame after each width no overlap, the strip in its box,
// no fit for 30 frames, and a hidden counter only where it does not fit.
async function sweepCase(browser, route) {
  const { ctx, page, errors, serveStatsOnce } = await sweepPage(browser, route, 1101, 200);
  try {
    const up = []; for (let w = 1101; w <= 1261; w += 10) up.push(w);
    up.push(1270);
    const down = []; for (let w = 1265; w >= 1101; w -= 20) down.push(w);
    const hiddenAt = [];
    for (const width of up.concat(down)) {
      await setWidth(page, width);
      const s = await cleanFromNextFrame(page, route + ' ' + width + ' px', false, { frames: 30, quiet: true });
      if (s.counterHidden) {
        hiddenAt.push(width);
        assert(s.droppable === 0, route + ' ' + width + ' px: the counter is hidden while ' + s.droppable + ' link(s) could still go to More');
        assert((await page.evaluate(counterWouldFit)) === false, route + ' ' + width + ' px: the counter is hidden although the bar fits with it');
      }
    }
    // A cold load at a narrow width fits the same as the sweep did.
    serveStatsOnce();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /pkts/.test(document.getElementById('navStats').textContent));
    await page.waitForFunction(() => { const i = document.querySelector('.nav-brand img.brand-logo'); return i && i.complete && i.naturalWidth > 0; });
    await cleanFromNextFrame(page, route + ' cold at 1105 px', false, { frames: 30, quiet: true });
    console.log('    counter hidden at: ' + (hiddenAt.join(', ') || 'none'));
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

// 1280 px and up, with an operator logo the size of the review's real data
// (144 px): the counter is there as before, and the bar is clean.
async function wideCase(browser, route) {
  const { ctx, page, errors } = await sweepPage(browser, route, 1280, 144);
  try {
    for (const width of [1280, 1366, 1440, 1920]) {
      await setWidth(page, width);
      const s = await cleanFromNextFrame(page, route + ' ' + width + ' px', false, { frames: 20, quiet: true });
      assert(!s.counterHidden, route + ' ' + width + ' px: the counter is hidden');
      const w = await page.evaluate(() => document.getElementById('navStats').getBoundingClientRect().width);
      assert(w > 100, route + ' ' + width + ' px: the counter is ' + w + ' px wide');
    }
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

// Hidden and shown again: the counter keeps the same text in the
// accessibility tree, is no live region, and the switch writes nothing into
// it (only its class changes), so a screen reader has nothing to announce.
async function a11yCase(browser) {
  const { ctx, page, errors } = await sweepPage(browser, '/#/analytics', 1366, 200);
  try {
    const counter = page.locator('#navStats');
    const shownTree = await counter.ariaSnapshot();
    assert(/234567/.test(shownTree), 'the counter is not in the accessibility tree while shown: ' + shownTree);
    const live = await page.evaluate(() => {
      const hits = [];
      for (let e = document.getElementById('navStats'); e; e = e.parentElement) {
        const role = e.getAttribute('role');
        if (e.hasAttribute('aria-live') || /^(status|alert|log|marquee|timer)$/.test(role || '')) hits.push(e.tagName + (e.id ? '#' + e.id : '') + ' ' + (role || 'aria-live'));
      }
      return hits;
    });
    assert(live.length === 0, 'a live region holds the counter: ' + live.join(', '));
    await page.evaluate(() => {
      window.__counterMut = [];
      new MutationObserver(list => list.forEach(m => window.__counterMut.push(m.type + ':' + (m.attributeName || '') + ':' + (m.target.id || m.target.nodeName))))
        .observe(document.getElementById('navStats'), { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await setWidth(page, 1150);
    const hid = await cleanFromNextFrame(page, 'hidden at 1150 px', false);
    assert(hid.counterHidden, 'precondition: the counter is hidden at 1150 px');
    const hiddenTree = await counter.ariaSnapshot();
    assert(hiddenTree === shownTree, 'the accessibility tree changed when the counter was hidden: ' + JSON.stringify(hiddenTree) + ' vs ' + JSON.stringify(shownTree));
    await setWidth(page, 1366);
    const back = await cleanFromNextFrame(page, 'back at 1366 px', false);
    assert(!back.counterHidden, 'the counter did not return at 1366 px');
    assert((await counter.ariaSnapshot()) === shownTree, 'the accessibility tree changed when the counter returned');
    // Only classes change: .sr-only on the counter (every fit sets it afresh)
    // and the .updated flash on its numbers. No node or text is written.
    const muts = await page.evaluate(() => window.__counterMut);
    assert(muts.some(m => m === 'attributes:class:navStats'), 'no class change on the counter recorded');
    assert(muts.every(m => /^attributes:class:/.test(m)), 'hiding/showing wrote more than a class: ' + JSON.stringify(muts.filter(m => !/^attributes:class:/.test(m))));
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
    for (const route of ['/#/analytics', '/#/tools/badges']) {
      await step(route + ' 1101-1270 px, six-digit counter, 200 px logo, wide font: clean and quiet at every width, the counter hidden only where it does not fit', () => sweepCase(browser, route));
      await step(route + ' 1280-1920 px, 144 px logo, wide font: the counter is there and the bar is clean', () => wideCase(browser, route));
    }
    await step('the counter hidden and shown again: same accessibility text, no live region, only its class changes', () => a11yCase(browser));
  } finally { await browser.close(); }
  console.log('\n  ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
