#!/usr/bin/env node
/* v0.2.13-rc4 QA fixes E2E: touch targets, the closed drawer's shadow and
 * the customizer's live reset dots.
 *
 * Against a running server (BASE_URL, default http://localhost:13581) on the
 * CI-prepared fixture, nothing stubbed but the client config's recommended
 * advert settings (so the cards carry the "Advert settings" check, as on a
 * server that enables it). My Mesh holds the two seed-245 repeaters, whose
 * advert intervals differ from that setting (a List attention marker).
 * Signed out. Light and dark:
 *
 *   F1  1024x768 touch: the List's attention marker is 44x44 px and every
 *       row stays 44 px tall. 1280x800 mouse: the marker stays 32x32 px,
 *       the rows 44 px (no desktop change).
 *   F4  375x560 and 1024x768 touch: every card button (Node page, Full
 *       health, View packets, View all) and the "Status evidence" and
 *       "Advert settings" summaries take a tap anywhere in a 44 px band
 *       centred on them, the remove ✕ in a 44x44 box, while their visible
 *       boxes (and so the cards) keep the compact size (review F-2); a real
 *       tap 20 px below the ✕'s centre removes the card. A hidden View all /
 *       Full names button stays hidden (review F-1). 1280x800 mouse: the
 *       same compact boxes, each hit inside its own box.
 *   F9  1024x768 and 1280x800, Home and Packets: the closed nav drawer has
 *       no box-shadow, and no drawer pixel reaches the viewport; open, it
 *       has its shadow; closed again (after the slide), none.
 *   F3  1280x800: Customize → Display → My Mesh. Each change to Default
 *       view, Trends and the map switch shows its reset dot at once, with
 *       the changed control still focused (no re-render, no reopen); a click
 *       on a new dot resets that value and removes the dot.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-rc4-qa-touch-targets-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { openMyMeshCards } = require('./tests/e2e-my-mesh-card');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const K1 = '245e2e0000000000000000000000000000000000000000000000000000000001';
const K2 = '245e2e0000000000000000000000000000000000000000000000000000000002';
const REC = { enabled: true, zeroHopIntervalMinutes: 240, floodIntervalHours: 47, minObservations: 3, tolerancePercent: 10, sourceName: 'Example guide' };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function newPage(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await ctx.addInitScript(([theme, keys]) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        localStorage.setItem('meshcore-my-nodes', JSON.stringify(keys.map((k) => ({ pubkey: k, name: '', addedAt: '2026-12-01T00:00:00Z' }))));
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }
    } catch (_) {}
    // The client config's theme fires theme-changed, and 300 ms later a
    // theme-refresh that redraws Home: a tap waits until that has settled.
    window.__lastThemeChange = 0;
    window.addEventListener('theme-changed', () => { window.__lastThemeChange = performance.now(); });
    const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
    apply();
    document.addEventListener('DOMContentLoaded', apply);
  }, [o.theme, [K1, K2]]);
  await ctx.route('**/api/config/client', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.nodes = Object.assign({}, body.nodes, { recommendedAdverts: REC });
    await route.fulfill({ response: res, body: JSON.stringify(body) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}
async function openHome(page, hash) {
  await page.goto(BASE + '/' + (hash || '#/home'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#myMeshOverview:not([hidden]) .mm-strip', { timeout: 15000 });
}
async function boxes(page, sel) {
  return page.$$eval(sel, (els) => els.filter((e) => e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect();
    return { t: (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
  }));
}

// ── F1 ──
async function listMarker(browser, theme, touch) {
  const viewport = touch ? { width: 1024, height: 768 } : { width: 1280, height: 800 };
  const { ctx, page, errors } = await newPage(browser, { viewport, touch, theme });
  try {
    await openHome(page, '#/home?view=list');
    await page.waitForSelector('#myMeshList tr.mm-row .mm-row-att', { timeout: 15000 });
    const att = await boxes(page, '#myMeshList .mm-row-att');
    assert(att.length >= 1, 'no attention marker');
    if (touch) att.forEach((b) => assert(b.w >= 44 && b.h >= 44, 'marker ' + b.w + 'x' + b.h + ' on touch'));
    else att.forEach((b) => assert(b.w === 32 && b.h === 32, 'marker ' + b.w + 'x' + b.h + ' with a mouse, want 32x32'));
    // The 44 px row (44.5 with its border) does not grow for the marker.
    const rows = await boxes(page, '#myMeshList tr.mm-row');
    assert(rows.length === 2, 'rows: ' + rows.length);
    rows.forEach((r) => assert(r.h >= 44 && r.h <= 45, 'a row is ' + r.h + ' px tall, want 44 (+ border)'));
    if (touch) {
      // A real tap near the marker's corner opens its reasons.
      const m = page.locator('#myMeshList .mm-row-att').first();
      const r = await m.boundingBox();
      await page.touchscreen.tap(r.x + 3, r.y + 3);
      await page.waitForSelector('#myMeshList .mm-row-att[aria-expanded="true"]', { timeout: 3000 });
    }
    assert(!errors.length, errors.join('\n'));
  } finally { await ctx.close(); }
}

// ── F4 ──
const CARD_CONTROLS = {
  btn: '.my-node-card .mnc-btn',
  remove: '.my-node-card .mnc-remove',
  evidence: '.my-node-card .mnc-evidence > summary',
  advert: '.my-node-card .rec-adverts > summary',
};
// Each visible control of one kind: its visible box, and whether a hit test
// lands on it at every probe point. The probes are the visible box's inner
// corners (no neighbour's hit area steals them) plus, on touch, the edges of
// a 44 px band centred on the control (44x44 for the remove button).
async function hitAreas(card, sel, touch) {
  return card.$$eval(sel, (els, touch) => els.filter((e) => e.getClientRects().length).map((e) => {
    const r = e.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    // 2.5 px in: a rounded corner (6 px radius) is not part of the box.
    const pts = [[r.left + 2.5, r.top + 2.5], [r.right - 2.5, r.top + 2.5], [r.left + 2.5, r.bottom - 2.5], [r.right - 2.5, r.bottom - 2.5]];
    if (touch) {
      pts.push([cx, cy - 21.5], [cx, cy + 21.5], [r.left + 2.5, cy - 21.5], [r.right - 2.5, cy + 21.5]);
      if (e.classList.contains('mnc-remove')) pts.push([cx - 21.5, cy - 21.5], [cx + 21.5, cy + 21.5], [cx + 21.5, cy - 21.5], [cx - 21.5, cy + 21.5]);
    }
    const miss = pts.filter(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return !hit || (hit !== e && !e.contains(hit));
    }).map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return '(' + Math.round(x - r.left) + ',' + Math.round(y - r.top) + ')→' + (hit ? hit.tagName.toLowerCase() + '.' + String(hit.className).split(' ')[0] : 'none');
    });
    return { t: (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, miss };
  }), touch);
}
async function cardControls(browser, theme, viewport, touch) {
  const { ctx, page, errors } = await newPage(browser, { viewport, touch, theme });
  try {
    await openHome(page);
    if (touch) await openMyMeshCards(page);
    await page.waitForSelector('.my-node-card .rec-adverts > summary', { timeout: 15000 });
    await page.waitForFunction(() => performance.now() - window.__lastThemeChange > 800, null, { timeout: 10000 });
    const cardHeights = () => page.$$eval('.my-node-card', (cs) => cs.map((c) => Math.round(c.getBoundingClientRect().height * 10) / 10));
    const all = {};
    for (const k of Object.keys(CARD_CONTROLS)) {
      all[k] = await boxes(page, CARD_CONTROLS[k]);
      assert(all[k].length >= 2, k + ': ' + all[k].length + ' found');
    }
    const labels = all.btn.map((b) => b.t);
    ['Node page', 'Full health', 'View packets'].forEach((t) => assert(labels.some((l) => l.indexOf(t) === 0), 'no ' + t + ' button: ' + labels));
    // The visible controls keep the compact layout on every device (review
    // F-2: a 44 px control made the cards ~80 px taller on touch).
    for (const k of ['btn', 'evidence', 'advert']) all[k].forEach((b) => assert(b.h < 44, k + ' "' + b.t + '" is ' + b.h + ' px tall, the card grew'));
    all.remove.forEach((b) => assert(b.h < 44 && b.w < 44, 'remove is ' + b.w + 'x' + b.h + ', the card grew'));
    // Every control is hit inside its own box, and on touch in its 44 px band.
    for (const card of await page.$$('.my-node-card')) {
      await card.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      for (const k of Object.keys(CARD_CONTROLS)) {
        const res = await hitAreas(card, CARD_CONTROLS[k].replace('.my-node-card ', ''), touch);
        res.forEach((b) => assert(!b.miss.length, k + ' "' + b.t + '" (' + b.w + 'x' + b.h + ') misses ' + b.miss.join(' ')));
      }
    }
    // A hidden View all / Full names button stays hidden (review F-1): the
    // touch rules must not give it a display that beats [hidden].
    const hiddenBefore = await page.$$eval('.my-node-card .mnc-view-all[hidden]', (bs) => bs.map((b) => b.getClientRects().length + ':' + getComputedStyle(b).display));
    hiddenBefore.forEach((v) => assert(v === '0:none', 'a hidden .mnc-view-all renders (' + v + ')'));
    const probe = await page.evaluate(() => {
      const a = document.querySelector('.my-node-card .mnc-actions');
      const b = document.createElement('button');
      b.className = 'mnc-btn mnc-view-all'; b.hidden = true; b.textContent = 'Full names →';
      a.appendChild(b);
      const out = b.getClientRects().length + ':' + getComputedStyle(b).display;
      b.remove();
      return out;
    });
    assert(probe === '0:none', 'a hidden .mnc-view-all renders (' + probe + ')');
    if (touch && viewport.width < 641) {
      // A real tap 20 px below the ✕'s centre (outside its visible box,
      // inside its 44x44 hit area) removes that card; the other card keeps
      // its height.
      const before = await cardHeights();
      const rm = page.locator('.my-node-card .mnc-remove').first();
      await rm.evaluate((el) => el.closest('.my-node-card').scrollIntoView({ block: 'center' }));
      const r = await rm.boundingBox();
      assert(r.height / 2 < 20, 'the ✕ is ' + r.height + ' px tall');
      page.once('dialog', (d) => d.accept());
      await page.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2 + 20);
      await page.waitForFunction(() => document.querySelectorAll('.my-node-card').length === 1, null, { timeout: 5000 });
      const after = await cardHeights();
      assert(before.indexOf(after[0]) >= 0, 'card heights ' + JSON.stringify(before) + ' → ' + JSON.stringify(after));
    }
    const side = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
    assert(side <= 0, 'sideways scroll ' + side);
    assert(!errors.length, errors.join('\n'));
  } finally { await ctx.close(); }
}

// ── F9 ──
async function drawerShadow(browser, theme, viewport, touch) {
  const { ctx, page, errors } = await newPage(browser, { viewport, touch, theme });
  try {
    for (const hash of ['#/home', '#/packets']) {
      await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.nav-drawer', { state: 'attached', timeout: 10000 });
      const closed = await page.$eval('.nav-drawer', (d) => {
        const r = d.getBoundingClientRect();
        return { shadow: getComputedStyle(d).boxShadow, right: r.right, open: d.classList.contains('is-open') };
      });
      assert(!closed.open, 'drawer open at load');
      assert(closed.shadow === 'none', hash + ': the closed drawer has box-shadow ' + closed.shadow);
      assert(closed.right <= 0, hash + ': the closed drawer reaches x=' + closed.right);
    }
    await page.evaluate(() => window.__navDrawer.open());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.nav-drawer')).boxShadow !== 'none', null, { timeout: 2000 });
    await page.evaluate(() => window.__navDrawer.close());
    await page.waitForFunction(() => {
      const d = document.querySelector('.nav-drawer');
      return d.getBoundingClientRect().right <= 0 && getComputedStyle(d).boxShadow === 'none';
    }, null, { timeout: 3000 });
    assert(!errors.length, errors.join('\n'));
  } finally { await ctx.close(); }
}

// ── F3 ──
async function customizerDots(browser, theme) {
  const { ctx, page, errors } = await newPage(browser, { viewport: { width: 1280, height: 800 }, touch: false, theme });
  try {
    await openHome(page);
    await page.click('#customizeToggle');
    await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
    await page.click('.cust-tab[data-tab="display"]');
    await page.waitForSelector('[data-cv2-my-mesh-section]', { timeout: 5000 });
    const dots = () => page.$$eval('[data-cv2-my-mesh-section] .cv2-override-dot', (ds) => ds.map((d) => d.getAttribute('data-reset-k')).sort());
    const expectDots = async (want, why) => {
      await page.waitForFunction((w) => {
        const got = Array.from(document.querySelectorAll('[data-cv2-my-mesh-section] .cv2-override-dot')).map((d) => d.getAttribute('data-reset-k')).sort();
        return JSON.stringify(got) === JSON.stringify(w);
      }, want, { timeout: 3000 }).catch(async () => { throw new Error(why + ': dots ' + JSON.stringify(await dots()) + ', want ' + JSON.stringify(want)); });
    };
    await expectDots([], 'a cold customizer');
    const trends = page.locator('[data-cv2-my-mesh="trends"]');
    await trends.click();
    await trends.selectOption('24h');
    await expectDots(['trends'], 'after Trends');
    await page.locator('[data-cv2-my-mesh="mapOpen"]').click();
    await expectDots(['mapOpen', 'trends'], 'after the map switch');
    const view = page.locator('[data-cv2-my-mesh="defaultView"]');
    await view.click();
    await view.selectOption('list');
    await expectDots(['defaultView', 'mapOpen', 'trends'], 'after Default view');
    // Live, not re-rendered: the control just changed still has the focus.
    assert(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-cv2-my-mesh') === 'defaultView'), 'focus left the select');
    // A dot added in place resets its value.
    await page.click('[data-cv2-my-mesh-section] .cv2-override-dot[data-reset-k="mapOpen"]');
    await expectDots(['defaultView', 'trends'], 'after the mapOpen dot');
    assert(!(await page.locator('[data-cv2-my-mesh="mapOpen"]').isChecked()), 'the map switch is back off');
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}').myMesh || null);
    assert(stored && stored.trends === '24h' && stored.defaultView === 'list' && Object.keys(stored).length === 2, 'stored ' + JSON.stringify(stored));
    assert(!errors.length, errors.join('\n'));
  } finally { await ctx.close(); }
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    for (const theme of ['light', 'dark']) {
      await step('F1 ' + theme + ': the List marker is 44 px on touch (1024x768)', () => listMarker(browser, theme, true));
      await step('F1 ' + theme + ': the List marker stays 32 px with a mouse (1280x800)', () => listMarker(browser, theme, false));
      await step('F4 ' + theme + ': card controls take a 44 px tap, the card keeps its height (375x560 touch); a tap below the ✕ hits it', () => cardControls(browser, theme, { width: 375, height: 560 }, true));
      await step('F4 ' + theme + ': card controls take a 44 px tap, the card keeps its height (1024x768 touch)', () => cardControls(browser, theme, { width: 1024, height: 768 }, true));
      await step('F4 ' + theme + ': card controls unchanged with a mouse (1280x800)', () => cardControls(browser, theme, { width: 1280, height: 800 }, false));
      await step('F9 ' + theme + ': no shadow from the closed drawer (1024x768 touch)', () => drawerShadow(browser, theme, { width: 1024, height: 768 }, true));
      await step('F9 ' + theme + ': no shadow from the closed drawer (1280x800)', () => drawerShadow(browser, theme, { width: 1280, height: 800 }, false));
      await step('F3 ' + theme + ': My Mesh reset dots follow each change live (1280x800)', () => customizerDots(browser, theme));
    }
  } finally { await browser.close(); }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
