#!/usr/bin/env node
/* #1033 phone polish (5a, 5b, 5c), against a running server.
 *
 * At 375x560 and 360x640, touch, light and dark, each from a cold start on
 * Home with one claimed node, by real taps:
 *  5a. Home → "Full health →": every .health-metric box is at most
 *      MAX_METRIC_PX tall (the column layout let flex-basis 140px become the
 *      height), the odd fifth box spans the two-column grid, the whole
 *      metric grid sits on screen between the top nav and the bottom nav
 *      once the card's smooth scroll settles, and nothing scrolls sideways.
 *      Leaving Home before the minimap's 100 ms invalidateSize timer fires
 *      throws nothing (the timer is held and released after Home is gone).
 *  5b. More → Nodes: the search input takes the full top-bar width, the
 *      whole placeholder fits inside it (canvas measureText with the input's
 *      font), and input.scrollWidth <= clientWidth.
 *  5c. With /api/nodes/<pubkey> answering 502, a tap on a node row opens
 *      "Failed to load node": no element and no text line of the error card
 *      runs past the card's right edge, and the page has no sideways scroll.
 *      A tap on "Try again" keeps it so.
 *  5b guard: on the Reach leaderboard the search input (#rrSearch, also
 *      .nodes-search) keeps align-self auto and the full width of its form.
 * 1280x800 guard: the desktop layout of the three places is unchanged
 * (metrics in a wrapping row, search on one row with the export button,
 * the error card centred at max 560 px).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1033-phone-polish-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes the PR screenshots. */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';

// Content (value + label, plus the traffic trend line) is 32-50 px and the
// box padding 24 px; 90 px leaves room for one wrapped label line.
const MAX_METRIC_PX = 90;
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }];
const THEMES = ['light', 'dark'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + err.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function newCtx(browser, vp, touch, theme, mine) {
  const ctx = await browser.newContext({ viewport: vp, hasTouch: touch, isMobile: touch, colorScheme: theme });
  await ctx.addInitScript(([t, m]) => {
    try {
      if (sessionStorage.getItem('t1033p-seeded')) return;
      sessionStorage.setItem('t1033p-seeded', '1');
      localStorage.setItem('meshcore-theme', t);
      localStorage.setItem('meshcore-user-level', 'experienced');
      localStorage.setItem('meshcore-gesture-hints-dismissed', '1');
      for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
      localStorage.setItem('meshcore-my-nodes', m);
    } catch (e) {}
  }, [theme, mine]);
  // Every document: app.js debounces the boot's theme-changed events into one
  // theme-refresh about 300 ms later, and Home answers it with renderHome,
  // which empties #homeHealth. Record both, so waitHomeReady can wait it out.
  await ctx.addInitScript(() => {
    window.__t1033pChanged = 0; window.__t1033pRefreshed = 0; window.__t1033pRefreshes = 0;
    window.addEventListener('theme-changed', () => { window.__t1033pChanged = performance.now(); });
    window.addEventListener('theme-refresh', () => { window.__t1033pRefreshed = performance.now(); window.__t1033pRefreshes++; });
  });
  // Home's health minimap schedules miniMap.invalidateSize() 100 ms after it
  // is built. Hold that one timer until the test releases it, so "leave Home
  // while it is pending" happens every run, not only on a fast machine.
  await ctx.addInitScript(() => {
    const realSetTimeout = window.setTimeout;
    window.__t1033pHeld = []; window.__t1033pReleased = 0; window.__t1033pRan = 0;
    window.setTimeout = function (fn, ms, ...args) {
      if (typeof fn === 'function' && /miniMap/.test(String(fn)) && /invalidateSize/.test(String(fn))) {
        window.__t1033pHeld.push(fn);
        return 0;
      }
      return realSetTimeout.call(window, fn, ms, ...args);
    };
    // Runs each held callback as its own task, so a throw is a pageerror.
    window.__t1033pRelease = () => {
      const q = window.__t1033pHeld.splice(0);
      window.__t1033pReleased += q.length;
      q.forEach((fn) => realSetTimeout.call(window, () => { try { fn(); } finally { window.__t1033pRan++; } }, 0));
      return q.length;
    };
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

// Every node detail call (/api/nodes/<64 hex>, any query) answers 502; the
// node list and the per-node sub-resources are left alone.
async function fail502(page) {
  await page.route((u) => /^\/api\/nodes\/[0-9a-f]{64}$/i.test(new URL(u).pathname), (r) =>
    r.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' }));
}

function measureHealth(page) {
  return page.evaluate(() => {
    const grid = document.querySelector('#homeHealth .health-metrics');
    if (!grid) throw new Error('#homeHealth .health-metrics is missing (Home re-rendered after the tap?)');
    const boxes = [...grid.querySelectorAll('.health-metric')].map((b) => {
      const r = b.getBoundingClientRect();
      return { h: Math.round(r.height), w: r.width, left: r.left, right: r.right };
    });
    const nav = document.querySelector('.top-nav');
    const bnav = document.querySelector('.bottom-nav');
    const bnavOn = bnav && getComputedStyle(bnav).display !== 'none';
    const cs = getComputedStyle(grid);
    const gr = grid.getBoundingClientRect();
    // The top nav scrolls with the page on phones; once it is gone, the
    // visible area starts at the viewport top.
    const navBottom = Math.max(0, nav ? nav.getBoundingClientRect().bottom : 0);
    const bnavTop = bnavOn ? bnav.getBoundingClientRect().top : innerHeight;
    return {
      boxes, gridH: gr.height, gridTop: gr.top, gridBottom: gr.bottom, gridRight: gr.right,
      // The grid's content box: what grid-column 1 / -1 spans.
      gridInnerW: grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
      navBottom, bnavTop,
      display: cs.display, dir: cs.flexDirection,
      visibleH: bnavTop - navBottom,
      vw: document.documentElement.clientWidth, docScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

function measureSearch(page) {
  return page.evaluate(() => {
    const inp = document.getElementById('nodeSearch');
    const bar = inp.closest('.nodes-topbar');
    const ci = getComputedStyle(inp), cb = getComputedStyle(bar);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = ci.font;
    const textBox = inp.clientWidth - parseFloat(ci.paddingLeft) - parseFloat(ci.paddingRight);
    const r = inp.getBoundingClientRect(), br = bar.getBoundingClientRect();
    const exp = document.getElementById('nodesExportBtn').getBoundingClientRect();
    return {
      placeholder: inp.placeholder, needed: ctx.measureText(inp.placeholder).width, textBox,
      width: r.width, barInner: br.width - parseFloat(cb.paddingLeft) - parseFloat(cb.paddingRight) - parseFloat(cb.borderLeftWidth) - parseFloat(cb.borderRightWidth),
      scrollW: inp.scrollWidth, clientW: inp.clientWidth, dir: cb.flexDirection,
      sameRowAsExport: Math.abs((r.top + r.height / 2) - (exp.top + exp.height / 2)) < 2,
      vw: document.documentElement.clientWidth, docScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

function measureError(page) {
  return page.evaluate(() => {
    const card = [...document.querySelectorAll('.node-full-body .node-full-card')].find((c) => /Failed to load node/.test(c.textContent));
    if (!card) return null;
    const cr = card.getBoundingClientRect();
    const cs = getComputedStyle(card);
    const inner = cr.right - parseFloat(cs.borderRightWidth);
    const offenders = [];
    card.querySelectorAll('*').forEach((e) => {
      const r = e.getBoundingClientRect();
      if (r.width === 0) return;
      if (r.right > inner + 0.5) offenders.push('box ' + (e.id || e.className || e.tagName) + ' right=' + Math.round(r.right));
      if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline') offenders.push('scroll ' + (e.id || e.className || e.tagName) + ' ' + e.scrollWidth + '>' + e.clientWidth);
    });
    // Each rendered text line, not only element boxes: an unbreakable word
    // paints past its block's box without growing it.
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const lr of range.getClientRects()) {
        if (lr.right > inner + 0.5) offenders.push('text "' + n.textContent.slice(0, 40) + '" right=' + Math.round(lr.right));
      }
    }
    return {
      offenders, text: card.textContent, left: cr.left, right: cr.right, width: cr.width,
      textAlign: cs.textAlign, maxWidth: cs.maxWidth,
      vw: document.documentElement.clientWidth, docScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

async function shot(page, name) {
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
}

async function waitConfig(page) {
  await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 15000 });
  await page.evaluate(() => window.MeshConfigReady);
}

// Home is ready for a tap once the customizer's boot init has run (it fires
// the last boot theme-changed, then sets initDone; a data-theme observer may
// fire one earlier) and no theme-changed is still waiting for its debounced
// theme-refresh, so no boot re-render can empty #homeHealth after the tap.
async function waitHomeReady(page) {
  await waitConfig(page);
  await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone &&
    window.__t1033pRefreshes > 0 && window.__t1033pChanged <= window.__t1033pRefreshed, null, { timeout: 15000 });
}

// Opens Full health and waits until its metric boxes are laid out with the
// final fonts. loadHealth writes the whole grid in one innerHTML.
async function openHealth(page, how) {
  if (how === 'tap') await page.locator('.mm-compact-toggle').first().tap({ timeout: 15000 });
  await page.locator('.mnc-btn[data-action="health"]').first()[how]({ timeout: 15000 });
  await page.waitForSelector('#homeHealth .health-metric', { state: 'visible', timeout: 15000 });
  await page.evaluate(() => document.fonts.ready.then(() => {}));
}

// loadHealth ends with a smooth scrollIntoView of the card. Resolves once the
// grid's on-screen top has not moved for 10 frames in a row.
async function waitScrollSettled(page) {
  await page.evaluate(() => new Promise((resolve, reject) => {
    const grid = document.querySelector('#homeHealth .health-metrics');
    if (!grid) { reject(new Error('#homeHealth .health-metrics is missing')); return; }
    let last = NaN, still = 0, frames = 0;
    (function tick() {
      const top = grid.getBoundingClientRect().top;
      still = Math.abs(top - last) < 0.5 ? still + 1 : 0;
      last = top;
      if (still >= 10) { resolve(); return; }
      if (++frames > 600) { reject(new Error('the health card is still scrolling after 600 frames')); return; }
      requestAnimationFrame(tick);
    })();
  }));
}

// Call once Home is gone: no #healthMap is left, and the held minimap timer
// (at least one, so this cannot pass vacuously) runs now, after destroy().
async function releaseMapTimers(page) {
  const n = await page.evaluate(() => {
    if (document.getElementById('healthMap')) throw new Error('#healthMap is still in the page; Home was not left');
    return window.__t1033pRelease();
  });
  assert(n >= 1, 'no minimap invalidateSize timer was held (did Full health build the minimap?)');
  await page.waitForFunction(() => window.__t1033pRan === window.__t1033pReleased, null, { timeout: 5000 });
}

function measureReachSearch(page) {
  return page.evaluate(() => {
    const inp = document.getElementById('rrSearch');
    const form = inp.closest('.rr-search');
    const cf = getComputedStyle(form);
    return {
      alignSelf: getComputedStyle(inp).alignSelf, width: inp.getBoundingClientRect().width,
      formInner: form.clientWidth - parseFloat(cf.paddingLeft) - parseFloat(cf.paddingRight),
      docScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

(async () => {
  const res = await fetch(BASE + '/api/nodes?limit=5');
  const list = ((await res.json()).nodes || []).filter((x) => x.public_key);
  assert(list.length > 0, 'fixture has no nodes');
  const mine = JSON.stringify([{ pubkey: list[0].public_key, name: list[0].name || 'n', addedAt: new Date().toISOString() }]);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });

  for (const theme of THEMES) {
    for (const vp of PHONES) {
      const tag = vp.width + 'x' + vp.height + ' ' + theme;
      const { ctx, page, errors } = await newCtx(browser, vp, true, theme, mine);
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await waitHomeReady(page);

      await step(tag + ': 5a Home → Full health: boxes ≤ ' + MAX_METRIC_PX + ' px, grid fits the screen, no sideways scroll', async () => {
        await openHealth(page, 'tap');
        await waitScrollSettled(page);
        const m = await measureHealth(page);
        await shot(page, `1033-5a-${vp.width}-${theme}`);
        assert(m.boxes.length === 5, 'boxes: ' + m.boxes.length);
        const tall = m.boxes.filter((b) => b.h > MAX_METRIC_PX);
        assert(tall.length === 0, 'box heights ' + m.boxes.map((b) => b.h).join(','));
        assert(m.gridH <= m.visibleH, 'grid ' + Math.round(m.gridH) + ' px > visible ' + Math.round(m.visibleH) + ' px');
        // On screen, after the card's scrollIntoView: below the top nav and
        // above the bottom nav, not only short enough to fit between them.
        assert(m.gridTop >= m.navBottom - 0.5 && m.gridBottom <= m.bnavTop + 0.5,
          'grid at y ' + Math.round(m.gridTop) + '–' + Math.round(m.gridBottom) + ', navs at ' + Math.round(m.navBottom) + ' and ' + Math.round(m.bnavTop));
        assert(m.boxes.every((b) => b.left >= -0.5 && b.right <= m.gridRight + 0.5), 'box past the grid: ' + JSON.stringify(m.boxes));
        // Two columns; the odd fifth box takes the whole row.
        assert(m.boxes.slice(0, 4).every((b) => b.w < m.gridInnerW * 0.6), 'boxes 1-4 widths ' + m.boxes.slice(0, 4).map((b) => Math.round(b.w)).join(','));
        assert(Math.abs(m.boxes[4].w - m.gridInnerW) <= 1, 'fifth box ' + Math.round(m.boxes[4].w) + ' px of a ' + Math.round(m.gridInnerW) + ' px grid');
        assert(m.docScroll <= 0, 'sideways scroll ' + m.docScroll);
      });

      await step(tag + ': 5a More → Nodes right after Full health: the pending minimap resize throws nothing', async () => {
        await page.locator('[data-bottom-nav-tab="more"]').tap({ timeout: 10000 });
        await page.locator('[data-bottom-nav-more-route="nodes"]').tap({ timeout: 10000 });
        await page.waitForSelector('#nodeSearch', { state: 'visible', timeout: 15000 });
        await releaseMapTimers(page);
        await page.evaluate(() => 0); // one more round trip for a pending pageerror
        const bad = errors.filter((e) => /invalidateSize/.test(e));
        assert(bad.length === 0, bad.join(' | '));
      });

      await step(tag + ': 5b More → Nodes: search is full width and its whole placeholder fits', async () => {
        await page.waitForSelector('#nodeSearch', { state: 'visible', timeout: 15000 });
        await page.waitForSelector('tr[data-key] td', { timeout: 30000 });
        await page.locator('#nodeSearch').tap();
        const m = await measureSearch(page);
        await shot(page, `1033-5b-${vp.width}-${theme}`);
        assert(m.placeholder === 'Search by name or pubkey prefix…', 'placeholder: ' + m.placeholder);
        assert(m.width >= m.barInner - 1, 'input ' + Math.round(m.width) + ' px of a ' + Math.round(m.barInner) + ' px bar');
        assert(m.needed <= m.textBox, 'placeholder needs ' + Math.round(m.needed) + ' px, has ' + Math.round(m.textBox));
        assert(m.scrollW <= m.clientW, 'input scrollWidth ' + m.scrollW + ' > clientWidth ' + m.clientW);
        assert(await page.evaluate(() => document.activeElement && document.activeElement.id === 'nodeSearch'), 'tap did not focus the search');
        assert(m.docScroll <= 0, 'sideways scroll ' + m.docScroll);
      });

      await step(tag + ': 5c node detail 502: "Failed to load node" wraps inside its card, also after Try again', async () => {
        await fail502(page);
        await page.evaluate(() => document.activeElement && document.activeElement.blur());
        await page.locator('tr[data-key] td:visible').first().tap({ timeout: 10000 });
        await page.waitForFunction(() => /Failed to load node/.test((document.querySelector('.node-full-body') || {}).textContent || ''), null, { timeout: 15000 });
        await page.waitForTimeout(200);
        let m = await measureError(page);
        await shot(page, `1033-5c-${vp.width}-${theme}`);
        assert(m && /API 502: \/nodes\/[0-9a-f]{64}/i.test(m.text), 'error text: ' + (m && m.text));
        assert(m.right <= m.vw + 0.5 && m.left >= -0.5, 'card [' + m.left + ',' + m.right + '] vw ' + m.vw);
        assert(m.offenders.length === 0, 'past the card edge: ' + m.offenders.join('; '));
        assert(m.docScroll <= 0, 'sideways scroll ' + m.docScroll);
        await page.locator('#nodeRetryBtn').tap();
        await page.waitForFunction(() => document.getElementById('nodeRetryBtn'), null, { timeout: 15000 });
        await page.waitForTimeout(200);
        m = await measureError(page);
        assert(m && m.offenders.length === 0 && m.docScroll <= 0, 'after Try again: ' + JSON.stringify(m && m.offenders));
      });

      await step(tag + ': 5b guard: the Reach leaderboard search is unchanged', async () => {
        await page.goto(BASE + '/#/reach-rank', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#rrSearch', { state: 'visible', timeout: 15000 });
        const m = await measureReachSearch(page);
        assert(m.alignSelf === 'auto', 'rrSearch align-self ' + m.alignSelf);
        assert(Math.abs(m.width - m.formInner) <= 1, 'rrSearch ' + Math.round(m.width) + ' px of a ' + Math.round(m.formInner) + ' px form');
        assert(m.docScroll <= 0, 'sideways scroll ' + m.docScroll);
      });

      await step(tag + ': no page errors', async () => { assert(errors.length === 0, errors.join(' | ')); });
      await ctx.close();
    }
  }

  // ── 1280x800 guard: the desktop layout is the one before the fix ──────────
  for (const theme of THEMES) {
    const tag = '1280x800 ' + theme;
    const { ctx, page, errors } = await newCtx(browser, { width: 1280, height: 800 }, false, theme, mine);
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await waitHomeReady(page);
    await step(tag + ': Home health metrics stay a wrapping row of short boxes', async () => {
      await openHealth(page, 'click');
      const m = await measureHealth(page);
      await shot(page, `1033-5a-1280-${theme}`);
      assert(m.display === 'flex' && m.dir === 'row', 'layout ' + m.display + ' ' + m.dir);
      assert(m.boxes.every((b) => b.h <= MAX_METRIC_PX), 'box heights ' + m.boxes.map((b) => b.h).join(','));
    });
    await step(tag + ': Nodes search stays on one row with the export button', async () => {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodeSearch', { state: 'visible', timeout: 15000 });
      // Same document (a hash change), so Home's pending minimap resize runs
      // after destroy(); the "no page errors" step below catches a throw.
      await releaseMapTimers(page);
      await page.waitForSelector('tr[data-key] td', { timeout: 30000 });
      const m = await measureSearch(page);
      await shot(page, `1033-5b-1280-${theme}`);
      assert(m.dir === 'row' && m.sameRowAsExport, 'top bar ' + m.dir + ', same row ' + m.sameRowAsExport);
      assert(m.needed <= m.textBox && m.width > 400, 'search ' + Math.round(m.width) + ' px');
    });
    await step(tag + ': the node error card stays centred, max 560 px, nothing past its edge', async () => {
      await fail502(page);
      await page.goto(BASE + '/#/nodes/' + list[1 % list.length].public_key, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => /Failed to load node/.test((document.querySelector('.node-full-body') || {}).textContent || ''), null, { timeout: 15000 });
      const m = await measureError(page);
      await shot(page, `1033-5c-1280-${theme}`);
      assert(m.textAlign === 'center' && m.maxWidth === '560px' && m.width <= 560, 'card ' + m.textAlign + ' ' + m.maxWidth + ' ' + m.width);
      assert(m.offenders.length === 0 && m.docScroll <= 0, 'past the edge: ' + m.offenders.join('; '));
    });
    await step(tag + ': no page errors', async () => { assert(errors.length === 0, errors.join(' | ')); });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
