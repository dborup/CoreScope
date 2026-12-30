#!/usr/bin/env node
/* #1033 bugs, part A (header and Home), against a running server:
 *  1. The Favorites (★) dropdown opens visibly. .top-nav keeps its
 *     overflow:hidden (the Priority+ nav relies on it), so the dropdown must
 *     not be clipped by it: the point in its middle hits the dropdown, its
 *     box lies inside the viewport and below the nav bar. On a phone it is
 *     opened from the bottom-nav More sheet (the ★ button is not shown there).
 *     The desktop click waits for load, not only networkidle (#1961); one
 *     more desktop light run makes every script run slow to keep that so.
 *  2. Removing the last My Mesh node with ✕ brings back the empty Home in
 *     place: the configured hero title (not a hardcoded "CoreScope"), the
 *     empty-state subtitle and "Claim your first node", without a reload.
 *  3. Picking a colourblind preset in Customize → Colors keeps the picked
 *     option in view instead of jumping the panel back to the top.
 *  4. A real desktop Customize click while the rest of the app loads opens
 *     the panel when the page is ready (#1815).
 * Each case runs at 1280x800 and 375x560, light and dark. */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';

const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 375, height: 560 }];
const THEMES = ['light', 'dark'];
// Visitor overrides (Customize → Branding/Home) that differ from the
// built-in "CoreScope", so a hardcoded fallback cannot pass by accident.
const OVERRIDES = { branding: { siteName: 'Test Mesh 1033' }, home: { heroTitle: 'Test Mesh 1033 Hero', heroSubtitle: 'Test subtitle 1033' } };

async function newPage(browser, vp, theme, seed) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.name === 'phone', isMobile: vp.name === 'phone' });
  await ctx.addInitScript(([t, s]) => {
    try {
      if (sessionStorage.getItem('t1033-seeded')) return; // seed once, not on every reload
      sessionStorage.setItem('t1033-seeded', '1');
      localStorage.setItem('meshcore-theme', t);
      localStorage.setItem('meshcore-user-level', 'experienced');
      for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
      for (const k of Object.keys(s)) localStorage.setItem(k, s[k]);
    } catch (e) {}
  }, [theme, seed]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return { ctx, page, errors };
}

async function firstNodes(n) {
  const res = await fetch(BASE + '/api/nodes?limit=' + n);
  const body = await res.json();
  const nodes = (body.nodes || []).filter(x => x.public_key);
  assert.ok(nodes.length >= n, 'fixture must have ' + n + ' nodes');
  return nodes.slice(0, n);
}

const tap = (page, vp, sel) => vp.name === 'phone' ? page.locator(sel).first().tap() : page.locator(sel).first().click();

// #1961: Playwright's networkidle is only "no request for 500 ms"; it does
// not wait for DOMContentLoaded. A loaded runner is still running the
// page's scripts after the network has gone quiet, so networkidle came
// before app.js had wired the ★ button and the click was lost. Every
// script run made slow, after it has downloaded, gives that quiet gap on
// any machine.
async function slowScriptRuns(page) {
  await page.route(/\.js\?v=/, async route => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: 'var t1961 = Date.now(); while (Date.now() - t1961 < 20) {}\n' + await res.text() });
  });
}

async function favoritesCase(browser, vp, theme, nodes, opts = {}) {
  const favs = JSON.stringify(nodes.map(n => n.public_key));
  const { ctx, page, errors } = await newPage(browser, vp, theme, { 'meshcore-favorites': favs });
  if (opts.slowScripts) await slowScriptRuns(page);
  const tag = '[favorites ' + vp.name + ' ' + theme + (opts.slowScripts ? ' slow scripts' : '') + '] ';
  const unanswered = new Map(); // /api request -> sent at, for the diagnosis below
  page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/')) unanswered.set(r, Date.now()); });
  page.on('requestfinished', r => unanswered.delete(r));
  page.on('requestfailed', r => unanswered.delete(r));
  await page.goto(BASE + '/#/packets', { waitUntil: 'networkidle' });
  if (opts.slowScripts) {
    assert.strictEqual(await page.evaluate(() => document.readyState), 'loading',
      tag + 'precondition: the slow script runs bring networkidle before DOMContentLoaded (raise their delay if not)');
  }
  // The ★ button is in the static HTML; app.js wires it on DOMContentLoaded.
  // load comes after that, networkidle can come before it (#1961).
  await page.waitForLoadState('load');
  if (vp.name === 'phone') {
    await tap(page, vp, '[data-bottom-nav-tab="more"]');
    await page.waitForSelector('[data-mpa-mirror="favToggle"]', { state: 'visible' });
    await tap(page, vp, '[data-mpa-mirror="favToggle"]');
  } else {
    await tap(page, vp, '#favToggle');
  }
  try {
    await page.waitForSelector('#favDropdown .fav-dd-item[data-key]', { timeout: 10000 });
  } catch (e) {
    // #1961: say which state the menu was in (closed, "Loading...", empty)
    // and which /api answers were still missing.
    const menu = await page.evaluate(() => {
      const d = document.getElementById('favDropdown');
      return { open: d.classList.contains('open'), text: d.textContent.trim().slice(0, 40), rows: d.querySelectorAll('.fav-dd-item[data-key]').length, readyState: document.readyState };
    }).catch(err => String(err));
    const waiting = [...unanswered].map(([r, at]) => new URL(r.url()).pathname + ' ' + (Date.now() - at) + ' ms');
    e.message += '\n' + tag + 'menu ' + JSON.stringify(menu) + '; unanswered /api: ' + JSON.stringify(waiting);
    throw e;
  }
  const geo = await page.evaluate(() => {
    const dd = document.getElementById('favDropdown');
    const r = dd.getBoundingClientRect();
    const nav = document.querySelector('.top-nav').getBoundingClientRect();
    // Every row (favourites and the footer link) must be the topmost element
    // at its centre: not clipped by the nav, not covered by the More sheet.
    const covered = [...dd.querySelectorAll('.fav-dd-item')].filter(a => {
      const ir = a.getBoundingClientRect();
      const hit = document.elementFromPoint(ir.left + ir.width / 2, ir.top + ir.height / 2);
      return !(hit && dd.contains(hit));
    }).map(a => a.textContent.trim());
    const sheet = document.querySelector('[data-bottom-nav-sheet]');
    return { covered, sheetShown: !!(sheet && !sheet.hidden),
      r: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      navBottom: nav.bottom, navOverflow: getComputedStyle(document.querySelector('.top-nav')).overflow,
      vw: innerWidth, vh: innerHeight,
    };
  });
  assert.ok(geo.r.height > 40 && geo.r.width > 200, tag + 'dropdown has a real box: ' + JSON.stringify(geo.r));
  assert.deepStrictEqual(geo.covered, [], tag + 'every row is the topmost element at its own centre (not clipped/covered)');
  assert.strictEqual(geo.sheetShown, false, tag + 'the More sheet is closed once Favorites is opened from it');
  assert.ok(geo.r.left >= 0 && geo.r.right <= geo.vw + 0.5 && geo.r.top >= 0 && geo.r.bottom <= geo.vh + 0.5, tag + 'inside the viewport: ' + JSON.stringify(geo));
  if (vp.name === 'desktop') assert.ok(geo.r.top >= geo.navBottom - 0.5, tag + 'opens below the nav bar');
  assert.strictEqual(geo.navOverflow, 'hidden', tag + '.top-nav keeps overflow:hidden for Priority+');
  // A click on a favourite closes the dropdown and opens the node.
  await tap(page, vp, '#favDropdown .fav-dd-item[data-key] .fav-dd-name');
  await page.waitForFunction(() => /^#\/nodes\//.test(location.hash));
  assert.strictEqual(await page.locator('#favDropdown').evaluate(d => d.classList.contains('open')), false, tag + 'closes on pick');
  assert.deepStrictEqual(errors, [], tag + 'no page errors');
  await ctx.close();
}

async function homeCase(browser, vp, theme, nodes) {
  const mine = JSON.stringify([{ pubkey: nodes[0].public_key, name: nodes[0].name || 'n', addedAt: new Date().toISOString() }]);
  const { ctx, page, errors } = await newPage(browser, vp, theme, { 'meshcore-my-nodes': mine, 'cs-theme-overrides': JSON.stringify(OVERRIDES) });
  await page.goto(BASE + '/#/home', { waitUntil: 'networkidle' });
  const tag = '[home ' + vp.name + ' ' + theme + '] ';
  if (vp.name === 'phone') await tap(page, vp, '.mm-compact-toggle');
  await page.waitForSelector('.mnc-remove', { timeout: 10000 });
  assert.strictEqual((await page.locator('.home-hero h1').textContent()).trim(), 'My Mesh', tag + 'starts in My Mesh');
  let reloaded = false;
  page.on('framenavigated', f => { if (f === page.mainFrame()) reloaded = true; });
  await tap(page, vp, '.mnc-remove');
  await page.waitForSelector('.onboarding-prompt h2', { state: 'visible', timeout: 5000 }).catch(() => {});
  const state = await page.evaluate(() => ({
    h1: document.querySelector('.home-hero h1').textContent.trim(),
    p: document.querySelector('.home-hero p').textContent.trim(),
    prompt: (() => { const el = document.querySelector('.onboarding-prompt'); return el && el.offsetParent !== null ? el.querySelector('h2').textContent.trim() : null; })(),
    cards: document.querySelectorAll('.my-nodes-grid .mnc-remove').length,
  }));
  assert.strictEqual(state.h1, OVERRIDES.home.heroTitle, tag + 'hero title is the configured one, not "CoreScope"');
  assert.strictEqual(state.p, OVERRIDES.home.heroSubtitle, tag + 'empty-state subtitle is back');
  assert.strictEqual(state.prompt, 'Claim your first node', tag + '"Claim your first node" is shown');
  assert.strictEqual(state.cards, 0, tag + 'no cards left');
  assert.strictEqual(reloaded, false, tag + 'no reload');
  // Claiming again from the same page still works (the search is wired).
  assert.ok(await page.locator('#homeSearch').isVisible(), tag + 'search is there to claim again');
  assert.deepStrictEqual(errors, [], tag + 'no page errors');
  await ctx.close();
}

async function colorsCase(browser, vp, theme) {
  const { ctx, page, errors } = await newPage(browser, vp, theme, {});
  await page.goto(BASE + '/#/packets', { waitUntil: 'networkidle' });
  const tag = '[colors ' + vp.name + ' ' + theme + '] ';
  if (vp.name === 'phone') {
    await tap(page, vp, '[data-bottom-nav-tab="more"]');
    await page.waitForSelector('[data-mpa-mirror="customizeToggle"]', { state: 'visible' });
    await tap(page, vp, '[data-mpa-mirror="customizeToggle"]');
  } else {
    await tap(page, vp, '#customizeToggle');
  }
  await page.waitForSelector('.cust-tab[data-tab="nodes"]', { state: 'visible' });
  await tap(page, vp, '.cust-tab[data-tab="nodes"]');
  // The last preset sits furthest down, so the jump is largest there.
  const sel = '[data-cv2-cb-preset]:not([data-cv2-cb-preset-none])';
  await page.waitForSelector(sel, { state: 'attached' });
  const value = await page.locator(sel).last().getAttribute('value');
  const row = page.locator(sel).last().locator('xpath=ancestor::label[1]');
  await row.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => document.querySelector('.cust-body').scrollTop);
  assert.ok(before > 0, tag + 'the preset list is below the fold (scrollTop ' + before + ')');
  await (vp.name === 'phone' ? row.tap() : row.click());
  await page.waitForFunction(v => document.body.getAttribute('data-cb-preset') === v, value);
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const after = await page.evaluate(v => {
    const body = document.querySelector('.cust-body');
    const radio = body.querySelector('[data-cv2-cb-preset][value="' + v + '"]');
    const b = body.getBoundingClientRect(); const r = radio.getBoundingClientRect();
    return { scrollTop: body.scrollTop, checked: radio.checked, inView: r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5,
      focused: document.activeElement === radio };
  }, value);
  assert.ok(after.checked, tag + 'the picked preset is checked');
  assert.ok(after.inView, tag + 'the picked preset stays in view (scrollTop ' + before + ' -> ' + after.scrollTop + ')');
  assert.ok(after.focused, tag + 'focus stays on the picked preset');
  // Clean up the stored preset for the next context (separate contexts anyway).
  assert.deepStrictEqual(errors, [], tag + 'no page errors');
  await ctx.close();
}

async function earlyCustomizeCase(browser, vp, theme) {
  const { ctx, page, errors } = await newPage(browser, vp, theme, {});
  let releaseApp;
  const appMayLoad = new Promise(resolve => { releaseApp = resolve; });
  try {
    // The button and its module are already on screen. Hold a later script
    // so a real click is delivered before DOMContentLoaded, not just early
    // relative to a timer on one particular runner.
    await page.route(/\/app\.js\?/, async route => {
      await appMayLoad;
      await route.continue();
    });
    await page.goto(BASE + '/#/packets', { waitUntil: 'commit' });
    await page.waitForFunction(() => window._customizerV2 && document.readyState === 'loading');
    await page.locator('#customizeToggle').click();
    releaseApp();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('.cust-tab[data-tab="nodes"]', { state: 'visible', timeout: 5000 });
    assert.deepStrictEqual(errors, [], '[early Customize ' + theme + '] no page errors');
  } finally {
    releaseApp();
    await ctx.close();
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  const only = process.env.T1033_ONLY || '';
  let passes = 0; const failures = [];
  try {
    const nodes = await firstNodes(2);
    for (const vp of VIEWPORTS) for (const theme of THEMES) {
      const cases = [['favorites', favoritesCase], ['home', homeCase], ['colors', colorsCase]];
      if (vp.name === 'desktop') cases.push(['early-customize', earlyCustomizeCase]);
      if (vp.name === 'desktop' && theme === 'light') cases.push(['favorites-slow-scripts', (b, v, t, n) => favoritesCase(b, v, t, n, { slowScripts: true })]);
      for (const [name, fn] of cases) {
        if (only && only !== name) continue;
        try { await fn(browser, vp, theme, nodes); passes++; console.log('  ✅ ' + name + ' ' + vp.name + ' ' + theme); }
        catch (e) { failures.push(e); console.error('  ❌ ' + name + ' ' + vp.name + ' ' + theme + ': ' + (e && e.message || e)); }
      }
    }
  } finally { await browser.close(); }
  if (failures.length) { console.error('  ❌ #1033 header/Home: ' + failures.length + ' failed, ' + passes + ' passed'); process.exit(1); }
  console.log('  ✅ #1033 header/Home: ' + passes + ' cases passed');
}
main().catch(e => { console.error('  ❌ ' + (e && e.stack || e)); process.exit(1); });
