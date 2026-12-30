#!/usr/bin/env node
/* #1971, against a running server: the Favorites (★) menu.
 *  1. One slow answer does not hide the other favourites: every favourite has
 *     its row at once (pending, said in words), the others fill in at once,
 *     the slow one fills in place when its answer arrives (same element, same
 *     order, focus kept), and the menu stays open (no row missing, no menu
 *     that closes by itself).
 *  2. A 503 (retried) changes only its own row and ends as "unavailable"; the
 *     request count is the one api() always had (1 + 6 retries).
 *  3. A node that is gone (404) reads "not found", the others are untouched.
 *  4. Close and open again while an answer is held: no second request, and an
 *     answer that arrives while the menu is closed writes nothing.
 *  5. A click on ★ made before DOMContentLoaded is kept and opens the menu once
 *     the page is ready (same idea as Customize, #1815).
 * Each case runs at 1280x800 and 375x560 (real taps on the phone), light and
 * dark. The held answer is held by the test, never by a timer. */
'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';

const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 375, height: 560 }];
const THEMES = ['light', 'dark'];
const GONE = 'ab'.repeat(32); // a key no node has
const HEALTH = /\/api\/nodes\/([0-9a-f]+)\/health/;

async function firstKeys(n) {
  const body = await (await fetch(BASE + '/api/nodes?limit=' + n)).json();
  const keys = (body.nodes || []).map(x => x.public_key).filter(Boolean);
  assert.ok(keys.length >= n, 'fixture must have ' + n + ' nodes');
  return keys.slice(0, n);
}

// opts.hold: keys whose health answer the test holds; opts.status: key -> status;
// opts.holdObservers: the /observers roster answer is held until h.releaseObservers()
async function newPage(browser, vp, theme, favs, opts) {
  opts = opts || {};
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.name === 'phone', isMobile: vp.name === 'phone' });
  await ctx.addInitScript(([t, f]) => {
    try {
      if (sessionStorage.getItem('t1971-seeded')) return;
      sessionStorage.setItem('t1971-seeded', '1');
      localStorage.setItem('meshcore-theme', t);
      localStorage.setItem('meshcore-user-level', 'experienced');
      for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
      localStorage.setItem('meshcore-favorites', f);
    } catch (e) {}
  }, [theme, JSON.stringify(favs)]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const ev = new EventEmitter();
  const count = {}; const gates = {};
  for (const k of opts.hold || []) { gates[k] = {}; gates[k].p = new Promise(r => { gates[k].release = r; }); }
  const obsGate = {}; obsGate.p = new Promise(r => { obsGate.release = r; });
  if (opts.holdObservers) {
    await page.route(/\/api\/observers(\?|$)/, async route => { ev.emit('req'); await obsGate.p; return route.continue(); });
  }
  await page.route(HEALTH, async route => {
    const pk = HEALTH.exec(route.request().url())[1];
    count[pk] = (count[pk] || 0) + 1;
    ev.emit('req');
    if (gates[pk]) await gates[pk].p;
    if (opts.status && opts.status[pk]) return route.fulfill({ status: opts.status[pk], contentType: 'application/json', body: '{}' });
    return route.continue();
  });
  const h = {
    ctx, page, errors, count, holdsObservers: !!opts.holdObservers,
    release: k => gates[k].release(),
    releaseObservers: () => obsGate.release(),
    // Resolves once cond() holds, re-checked on every request that reaches the route.
    until: cond => new Promise(resolve => {
      const check = () => { if (cond()) { ev.off('req', check); resolve(); } };
      ev.on('req', check); check();
    }),
    vp,
  };
  return h;
}

const tap = (h, sel) => h.vp.name === 'phone' ? h.page.locator(sel).first().tap() : h.page.locator(sel).first().click();

async function openMenu(h) {
  if (h.vp.name === 'phone') {
    await tap(h, '[data-bottom-nav-tab="more"]');
    await h.page.waitForSelector('[data-mpa-mirror="favToggle"]', { state: 'visible' });
    await tap(h, '[data-mpa-mirror="favToggle"]');
  } else await tap(h, '#favToggle');
  await h.page.waitForSelector('#favDropdown.open .fav-dd-item[data-key]');
}
async function closeMenu(h) {
  // A tap outside the menu and the star.
  if (h.vp.name === 'phone') await h.page.touchscreen.tap(8, 300); else await h.page.mouse.click(8, 400);
  await h.page.waitForFunction(() => !document.getElementById('favDropdown').classList.contains('open'));
}
const isOpen = h => h.page.evaluate(() => document.getElementById('favDropdown').classList.contains('open'));
const keysInMenu = h => h.page.evaluate(() => [...document.querySelectorAll('#favDropdown .fav-dd-item[data-key]')].map(a => a.dataset.key));
const stateOf = (h, pk) => h.page.evaluate(k => {
  const a = [...document.querySelectorAll('#favDropdown .fav-dd-item[data-key]')].find(x => x.dataset.key === k);
  return a ? { state: a.dataset.state, meta: a.querySelector('.fav-dd-meta').textContent, label: a.querySelector('.fav-dd-status').getAttribute('aria-label'), name: a.querySelector('.fav-dd-name').textContent } : null;
}, pk);
const waitFilled = (h, pk) => h.page.waitForFunction(k => {
  const a = [...document.querySelectorAll('#favDropdown .fav-dd-item[data-key]')].find(x => x.dataset.key === k);
  return a && a.dataset.state && a.dataset.state !== 'checking';
}, pk);
// A page that holds the roster answer never goes network-idle: wait for load.
const goto = h => h.page.goto(BASE + '/#/packets', { waitUntil: h.holdsObservers ? 'load' : 'networkidle' });

// WCAG-style contrast of the pending text against what is behind it.
async function pendingContrast(h, pk) {
  return h.page.evaluate(k => {
    const a = [...document.querySelectorAll('#favDropdown .fav-dd-item[data-key]')].find(x => x.dataset.key === k);
    const rgb = s => (s.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
    const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const fg = rgb(getComputedStyle(a.querySelector('.fav-dd-meta')).color);
    let el = a, bg = null;
    while (el && !bg) { const c = getComputedStyle(el).backgroundColor; const m = c.match(/[\d.]+/g); if (m && (m.length < 4 || Number(m[3]) > 0.9)) bg = rgb(c); el = el.parentElement; }
    const l1 = lum(fg), l2 = lum(bg || [255, 255, 255]);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }, pk);
}

async function slowCase(browser, vp, theme, keys) {
  const h = await newPage(browser, vp, theme, keys, { hold: [keys[0]] });
  const tag = '[slow ' + vp.name + ' ' + theme + '] ';
  try {
    await h.page.clock.install();
    await goto(h);
    await openMenu(h);
    await h.until(() => keys.every(k => h.count[k] >= 1));
    // One row per favourite, in the stored order, at once.
    assert.deepStrictEqual(await keysInMenu(h), keys, tag + 'a row for every favourite, in order, while one answer is held');
    await waitFilled(h, keys[1]); await waitFilled(h, keys[2]);
    const pending = await stateOf(h, keys[0]);
    assert.strictEqual(pending.state, 'checking', tag + 'the held row is pending');
    assert.ok(/checking/.test(pending.meta) && pending.label === 'checking', tag + 'pending is said in words, not only a colour: ' + JSON.stringify(pending));
    assert.ok(await pendingContrast(h, keys[0]) >= 3, tag + 'pending text is readable in ' + theme);
    // Mark the rows, focus a filled one: both must survive the late answer.
    await h.page.evaluate(() => document.querySelectorAll('#favDropdown .fav-dd-item[data-key]').forEach((a, i) => { a.__mark = i; }));
    await h.page.locator('#favDropdown .fav-dd-item[data-key]').nth(1).focus();
    // A long time passes with the answer held: the menu stays open.
    await h.page.clock.runFor(120000);
    assert.strictEqual(await isOpen(h), true, tag + 'the menu does not close by itself');
    assert.deepStrictEqual(await keysInMenu(h), keys, tag + 'no row went missing');
    h.release(keys[0]);
    await waitFilled(h, keys[0]);
    const after = await h.page.evaluate(() => ({
      marks: [...document.querySelectorAll('#favDropdown .fav-dd-item[data-key]')].map(a => a.__mark),
      focusIdx: [...document.querySelectorAll('#favDropdown .fav-dd-item[data-key]')].indexOf(document.activeElement),
    }));
    assert.deepStrictEqual(after.marks, [0, 1, 2], tag + 'rows filled in place: same elements, same order');
    assert.strictEqual(after.focusIdx, 1, tag + 'focus stays on the row it was on');
    assert.strictEqual(await isOpen(h), true, tag + 'still open after the late answer');
    assert.deepStrictEqual(keys.map(k => h.count[k]), [1, 1, 1], tag + 'one health request per favourite');
    assert.deepStrictEqual(h.errors, [], tag + 'no page errors');
  } finally { await h.ctx.close(); }
}

async function error503Case(browser, vp, theme, keys) {
  const h = await newPage(browser, vp, theme, keys, { status: { [keys[0]]: 503 } });
  const tag = '[503 ' + vp.name + ' ' + theme + '] ';
  try {
    await h.page.clock.install();
    await goto(h);
    await openMenu(h);
    await waitFilled(h, keys[1]); await waitFilled(h, keys[2]);
    assert.strictEqual((await stateOf(h, keys[0])).state, 'checking', tag + 'a retried row stays pending, the menu is usable');
    // api() retries a 503 up to 6 times: drive its backoff with the fake clock.
    for (let n = 1; n <= 7; n++) {
      await h.until(() => h.count[keys[0]] >= n);
      for (let i = 0; i < 200 && n < 7 && h.count[keys[0]] < n + 1; i++) { await h.page.clock.runFor(31000); await h.page.evaluate(() => 0); }
    }
    await waitFilled(h, keys[0]);
    const row = await stateOf(h, keys[0]);
    assert.strictEqual(row.state, 'unavailable', tag + 'a refused answer says so on its own row: ' + JSON.stringify(row));
    assert.strictEqual(row.meta, 'unavailable');
    for (const k of [keys[1], keys[2]]) assert.ok(!['checking', 'unavailable', 'not found'].includes((await stateOf(h, k)).state), tag + 'other rows are untouched');
    assert.strictEqual(h.count[keys[0]], 7, tag + 'request count is the one api() always made (1 + 6 retries)');
    assert.strictEqual(await isOpen(h), true, tag + 'menu still open');
    assert.deepStrictEqual(h.errors, [], tag + 'no page errors');
  } finally { await h.ctx.close(); }
}

async function error404Case(browser, vp, theme, keys) {
  const favs = [keys[0], GONE, keys[1]];
  const h = await newPage(browser, vp, theme, favs, {});
  const tag = '[404 ' + vp.name + ' ' + theme + '] ';
  try {
    await goto(h);
    await openMenu(h);
    await waitFilled(h, GONE);
    const row = await stateOf(h, GONE);
    assert.strictEqual(row.state, 'not found', tag + 'a node that is gone reads "not found": ' + JSON.stringify(row));
    assert.strictEqual(row.meta, 'not found');
    for (const k of [keys[0], keys[1]]) { await waitFilled(h, k); assert.ok(!['checking', 'unavailable', 'not found'].includes((await stateOf(h, k)).state), tag + 'others are untouched'); }
    assert.deepStrictEqual(await keysInMenu(h), favs, tag + 'all rows, in order');
    assert.deepStrictEqual(h.errors.filter(e => !/404/.test(e)), [], tag + 'no page errors');
  } finally { await h.ctx.close(); }
}

async function reopenCase(browser, vp, theme, keys) {
  const h = await newPage(browser, vp, theme, keys, { hold: [keys[0]] });
  const tag = '[close-open ' + vp.name + ' ' + theme + '] ';
  try {
    await goto(h);
    await openMenu(h);
    await h.until(() => h.count[keys[0]] >= 1);
    await closeMenu(h);
    await openMenu(h);
    await waitFilled(h, keys[1]); await waitFilled(h, keys[2]);
    assert.strictEqual(h.count[keys[0]], 1, tag + 'no request is sent twice for the held answer');
    h.release(keys[0]);
    await waitFilled(h, keys[0]);
    assert.strictEqual(h.count[keys[0]], 1, tag + 'still one request');
    assert.deepStrictEqual(await keysInMenu(h), keys, tag + 'new menu complete');
    // Now an answer that arrives while the menu is closed writes nothing.
    // The roster answer is held too: it must not write into a closed menu
    // either (the live() guard on the roster answer).
    const g = await newPage(browser, vp, theme, keys, { hold: [keys[0]], holdObservers: true });
    try {
      await goto(g);
      await openMenu(g);
      await g.until(() => g.count[keys[0]] >= 1);
      await waitFilled(g, keys[1]); await waitFilled(g, keys[2]);
      await closeMenu(g);
      await g.page.evaluate(() => {
        window.__muts = 0;
        new MutationObserver(m => { window.__muts += m.length; }).observe(document.getElementById('favDropdown'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-state', 'class', 'title', 'aria-label'] });
      });
      g.release(keys[0]);
      await g.page.waitForFunction(k => _apiCache.has('/nodes/' + k + '/health'), keys[0]);
      await g.page.evaluate(() => new Promise(r => setTimeout(r, 0)));
      assert.strictEqual(await g.page.evaluate(() => window.__muts), 0, tag + 'an old answer writes nothing into a closed menu');
      g.releaseObservers();
      await g.page.waitForFunction(() => _apiCache.has('/observers'));
      await g.page.evaluate(() => new Promise(r => setTimeout(r, 0)));
      assert.strictEqual(await g.page.evaluate(() => window.__muts), 0, tag + 'a late roster answer writes nothing into a closed menu');
      await openMenu(g);
      await waitFilled(g, keys[0]);
      assert.strictEqual(g.count[keys[0]], 1, tag + 'reopening uses the answer already in: no second request');
    } finally { await g.ctx.close(); }
    assert.deepStrictEqual(h.errors, [], tag + 'no page errors');
  } finally { await h.ctx.close(); }
}

async function earlyClickCase(browser, vp, theme, keys) {
  const h = await newPage(browser, vp, theme, keys, {});
  const tag = '[early-star ' + vp.name + ' ' + theme + '] ';
  let releaseApp;
  const appMayLoad = new Promise(resolve => { releaseApp = resolve; });
  try {
    // Hold app.js so a real click is delivered before DOMContentLoaded.
    await h.page.route(/\/app\.js\?/, async route => { await appMayLoad; await route.continue(); });
    await h.page.goto(BASE + '/#/packets', { waitUntil: 'commit' });
    await h.page.waitForSelector('#favToggle', { state: 'visible' });
    assert.strictEqual(await h.page.evaluate(() => document.readyState), 'loading', tag + 'the click comes before DOMContentLoaded');
    await h.page.locator('#favToggle').click();
    await h.page.locator('#favToggle').click({ force: true }); // two early clicks still open it once
    releaseApp();
    await h.page.waitForLoadState('domcontentloaded');
    await h.page.waitForSelector('#favDropdown.open .fav-dd-item[data-key]', { timeout: 10000 });
    assert.deepStrictEqual(await keysInMenu(h), keys, tag + 'the early click opened the menu with every favourite');
    await h.page.waitForLoadState('load');
    assert.strictEqual(await isOpen(h), true, tag + 'opened once, not toggled shut by the second click');
    assert.deepStrictEqual(h.errors, [], tag + 'no page errors');
  } finally { releaseApp(); await h.ctx.close(); }
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  const only = process.env.T1971_ONLY || '';
  let passes = 0; const failures = [];
  try {
    const keys = await firstKeys(3);
    for (const vp of VIEWPORTS) for (const theme of THEMES) {
      const cases = [['slow', slowCase], ['503', error503Case], ['404', error404Case], ['close-open', reopenCase]];
      if (vp.name === 'desktop') cases.push(['early-star', earlyClickCase]);
      for (const [name, fn] of cases) {
        if (only && only !== name) continue;
        try { await fn(browser, vp, theme, keys); passes++; console.log('  ✅ ' + name + ' ' + vp.name + ' ' + theme); }
        catch (e) { failures.push(e); console.error('  ❌ ' + name + ' ' + vp.name + ' ' + theme + ': ' + (e && e.message || e)); }
      }
    }
  } finally { await browser.close(); }
  if (failures.length) { console.error('  ❌ #1971 favourites menu: ' + failures.length + ' failed, ' + passes + ' passed'); process.exit(1); }
  console.log('  ✅ #1971 favourites menu: ' + passes + ' cases passed');
}
main().catch(e => { console.error('  ❌ ' + (e && e.stack || e)); process.exit(1); });
