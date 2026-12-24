#!/usr/bin/env node
/**
 * E2E (#1039 M1): Home's "Find your area" by postnummer, on a real Go
 * server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with
 * test-fixtures/seed-1039-home-area-nodes.sql (a repeater and a companion
 * in 8000 Aarhus C, plus a repeater hidden by hiddenNamePrefixes and one by
 * nodeBlacklist), with share.areas on and dagi.gapLinks set (a good
 * observer guide URL and a javascript: hardware URL that must be dropped).
 * A second server has dagi.enabled false. Nothing leaves the machine.
 *
 * Asserts:
 *   1. Phone 375x560, touch, cold start (no saved level): #/home?postnr=8000
 *      shows the card above the experience chooser, which stays unanswered;
 *      the site-wide DAGI filter is not set or saved; one area request.
 *   1b. Under My Mesh: at 1280x800 and 375x560, with and without My Mesh
 *      nodes, the block is inside .home-hero, below #homeSearch and the
 *      account line, above #myNodesGrid, centred on the search's column and
 *      no wider, read left to right; the area field comes after the search
 *      and before every node card in the tab order. Also checked after the
 *      chooser's "I'm new" in 2.
 *   2. Phone, cold #/home, real taps: an empty block over the chooser
 *      (#1326 M1), "I'm new"; Home has made
 *      no DAGI request; a tap on the field loads the config; typing 8000
 *      and tapping Find makes exactly one dagi-area request (postnr=8000),
 *      shows the card and writes #/home?postnr=8000; 80000 is refused inline
 *      and 9999 says "There is no postnummer 9999", neither sends anything,
 *      and the hash loses postnr; 1200 is the København K group (the
 *      request asks for 1050, the hash keeps 1200); the Share chip copies
 *      /p?postnr=8000; the Map chip lands on #/map?postnr=8000 with the
 *      filter applied; no sideways scroll; every control is at least 44x44.
 *   3. Hidden nodes never leak: the 8000 card counts 1 of 1 repeaters and 2
 *      nodes' roles, and neither the page nor the area answer names or keys
 *      the hidden repeaters.
 *   4. Desktop 1280x800: the lookup, the Live and Area analytics chips land
 *      on #/live?postnr=8000 and #/analytics?tab=dagi-areas&postnr=8000; a
 *      7620 card lists every gap, links the observer guide and drops the
 *      javascript: hardware link; a Home re-render (the level toggle) asks
 *      nothing again; deep links #/home?postnr=9999 and ?postnr=abc show the
 *      error, lose postnr and send nothing.
 *   5. Light and dark at 375x560 and 1280x800: axe (wcag2a, wcag2aa) finds
 *      no violation in the block with the card shown; screenshots.
 *   6. dagi.enabled false: no block, and no DAGI request on Home.
 *   7. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1039-home-area-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1039-home-area-nodes.sql';
const HIDDEN_PK = 'e1039d0100000000000000000000000000000000000000000000000000000001';
const BLACK_PK = 'e1039d0200000000000000000000000000000000000000000000000000000002';
const OBS_GUIDE = 'https://guide.example/observer';
const CONFIG = {
  hiddenNamePrefixes: ['🚫'],
  nodeBlacklist: [BLACK_PK],
  share: { areas: { enabled: true } },
  dagi: { gapLinks: { observerGuideUrl: OBS_GUIDE, hardwareUrl: 'javascript:alert(1)' } },
};
const PHONE = { width: 375, height: 560 };
const DESKTOP = { width: 1280, height: 800 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

/** Every DAGI request the page makes: the area lookups and the config. */
function watch(page) {
  const t = { area: [], config: 0 };
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname === '/api/analytics/dagi-area') t.area.push(u.search);
    if (u.pathname === '/api/config/dagi') t.config++;
  });
  return t;
}

const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
const hintText = (page) => page.evaluate(() => (document.getElementById('homeAreaHint') || {}).textContent || '');
const cardShown = (page) => page.evaluate(() => { const c = document.getElementById('homeAreaCard'); return !!c && !c.hidden && c.textContent.length > 0; });
const settle = (page, ms) => page.waitForTimeout(ms);

async function context(browser, base, viewport, opts) {
  const o = opts || {};
  const phone = viewport.width < 600;
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base });
  await ctx.addInitScript(([level, theme, myNodes]) => {
    try {
      if (level) localStorage.setItem('meshcore-user-level', level);
      if (theme) localStorage.setItem('meshcore-theme', theme);
      if (myNodes) localStorage.setItem('meshcore-my-nodes', myNodes);
    } catch (_) { /* storage blocked */ }
    // A copy, not the OS share sheet, so the copied link can be read.
    try { Object.defineProperty(Navigator.prototype, 'share', { value: undefined, configurable: true }); } catch (_) { /* */ }
  }, [o.level || '', o.theme || '', o.myNodes ? JSON.stringify(o.myNodes) : '']);
  return ctx;
}

async function stubCopy(page) {
  await page.evaluate(() => {
    window.__copied = [];
    window.copyToClipboard = (t, ok) => { window.__copied.push(t); if (ok) ok(); };
  });
}

async function noOverflow(page, width) {
  const sw = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
  assert(sw <= width, 'page is ' + sw + ' px wide at ' + width);
}

async function bigEnough(page) {
  const small = await page.evaluate(() => [...document.querySelectorAll('#homeAreaInput, .home-area-find, .home-area-chip')]
    .filter(e => e.offsetParent !== null)
    .map(e => { const r = e.getBoundingClientRect(); return { c: e.className, t: e.textContent.trim(), w: r.width, h: r.height }; })
    .filter(r => r.w < 44 || r.h < 44));
  assert.deepEqual(small, [], 'controls under 44x44');
}

async function typeCode(page, code, phone) {
  if (phone) await tapWhenSettled(page, '#homeAreaInput');
  else await page.click('#homeAreaInput');
  await page.fill('#homeAreaInput', '');
  await page.keyboard.type(code);
}

async function find(page, phone) {
  if (phone) await tapWhenSettled(page, '.home-area-find');
  else await page.click('.home-area-find');
}

async function waitCard(page, title) {
  await page.waitForFunction((t) => {
    const e = document.querySelector('#homeAreaCard:not([hidden]) .home-area-title');
    return e && e.textContent === t;
  }, title, { timeout: 15000 });
}

async function axeClean(page, label) {
  // The page-enter fade (app.js) would read as low contrast: wait for every
  // finite animation to end first.
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(a => a.effect && a.effect.getComputedTiming().iterations !== Infinity)
    .map(a => a.finished.catch(() => {}))));
  const r = await new AxeBuilder({ page }).include('#homeArea').withTags(['wcag2a', 'wcag2aa']).analyze();
  const v = r.violations.map(x => x.id + ' (' + x.nodes.length + '): ' + x.nodes.map(n => n.target.join(' ')).slice(0, 3).join(', '));
  assert.deepEqual(v, [], label + ' axe violations');
  assert(r.passes.length > 0, label + ': axe saw nothing (false-clean)');
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.locator('#homeArea').screenshot({ path: path.join(SHOTS, name + '.png') });
}

/**
 * The block sits in the hero under My Mesh: inside .home-hero, below the
 * search (and the account line), above the node cards, centred on the
 * search's column and no wider; the area field comes after the search and
 * before every card control in the tab order.
 */
async function underMyMesh(page, label) {
  const r = await page.evaluate(() => {
    const area = document.getElementById('homeArea');
    const hero = document.querySelector('.home-hero');
    const box = (e) => e.getBoundingClientRect();
    const a = box(area), s = box(document.getElementById('homeSearch'));
    const acc = box(document.getElementById('homeAccount'));
    const wrap = box(document.querySelector('.home-search-wrap'));
    const grid = document.getElementById('myNodesGrid');
    const focusable = [...document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]')]
      .filter(e => e.tabIndex >= 0 && !e.disabled && e.offsetParent !== null);
    const at = (e) => focusable.indexOf(e);
    const cardIdx = focusable.filter(e => grid.contains(e)).map(at);
    return {
      inHero: !!hero && hero.contains(area),
      belowSearch: a.top >= s.bottom - 0.5 && a.top >= acc.bottom - 0.5,
      aboveCards: a.bottom <= box(grid).top + 0.5 && a.bottom <= box(hero).bottom + 0.5,
      centred: Math.abs((a.left + a.right) / 2 - (wrap.left + wrap.right) / 2) <= 1,
      notWider: a.width <= wrap.width + 0.5,
      textAlign: getComputedStyle(area).textAlign,
      tab: at(document.getElementById('homeSearch')) < at(document.getElementById('homeAreaInput')) &&
        cardIdx.every(i => i > at(document.getElementById('homeAreaInput'))),
    };
  });
  assert.deepEqual(r, { inHero: true, belowSearch: true, aboveCards: true, centred: true, notWider: true, textAlign: 'left', tab: true },
    label + ': the block sits under My Mesh ' + JSON.stringify(r));
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1039-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  const servers = [];
  const track = (page) => page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    const on = await startServer(serverBin, path.join(scratch, 'on'), {}, SEED, CONFIG);
    servers.push(on);
    const BASE = on.base;
    console.log('\n#1039 M1 — Home: Find your area (' + BASE + ')\n');

    await step('phone, cold #/home?postnr=8000: the card above the unanswered chooser, no site-wide filter', async () => {
      const ctx = await context(browser, BASE, PHONE);
      const page = await ctx.newPage();
      track(page);
      const t = watch(page);
      await page.goto('/#/home?postnr=8000');
      await waitCard(page, '8000 Aarhus C');
      const pos = await page.evaluate(() => {
        const card = document.getElementById('homeAreaCard').getBoundingClientRect();
        const ch = document.querySelector('.home-chooser').getBoundingClientRect();
        return { cardBottom: card.bottom, chooserTop: ch.top };
      });
      assert(pos.cardBottom <= pos.chooserTop, 'card above the chooser ' + JSON.stringify(pos));
      const st = await page.evaluate(() => ({ level: localStorage.getItem('meshcore-user-level'), dagi: localStorage.getItem('meshcore-dagi-filter'), sel: window.DagiFilter.getSelected() }));
      assert.deepEqual(st, { level: null, dagi: null, sel: null });
      const stored = await page.evaluate(() => Object.keys(localStorage).filter(k => /postnr|8000|Aarhus/.test(k + '=' + localStorage.getItem(k))));
      assert.deepEqual(stored, [], 'the lookup lives in the URL only');
      assert.deepEqual(t.area, ['?postnr=8000']);
      assert.equal((await hashParams(page)).postnr, '8000');
      await noOverflow(page, PHONE.width);
      await ctx.close();
    });

    for (const [vp, label] of [[DESKTOP, 'desktop'], [PHONE, 'phone']]) {
      for (const nodes of [true, false]) {
        await step(label + (nodes ? ', My Mesh with nodes' : ', no My Mesh nodes') + ': the block sits in the hero under the search, above the cards', async () => {
          const ctx = await context(browser, BASE, vp, {
            level: 'new',
            myNodes: nodes ? [{ pubkey: 'e1039a0100000000000000000000000000000000000000000000000000000001', name: 'DK1039 Aarhus C rep', addedAt: 1 }] : null,
          });
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/home?postnr=8000');
          await waitCard(page, '8000 Aarhus C');
          if (nodes) await page.waitForSelector('#myNodesGrid .my-node-card', { timeout: 15000 });
          assert.equal((await page.locator('.home-hero h1').textContent()) === 'My Mesh', nodes, 'the My Mesh hero iff there are nodes');
          await underMyMesh(page, label);
          await noOverflow(page, vp.width);
          await ctx.close();
        });
      }
    }

    await step('phone, cold #/home with real taps: chooser, lookup, errors, group, share, map', async () => {
      const ctx = await context(browser, BASE, PHONE);
      const page = await ctx.newPage();
      track(page);
      const t = watch(page);
      await page.goto('/#/home');
      await page.waitForSelector('#chooseNew');
      // #1326 M1: the block is over the chooser on every cold start, empty
      // without a postnr link.
      await page.waitForSelector('.home-area-slot + .home-chooser', { state: 'attached' });
      await page.waitForSelector('#homeAreaSlot #homeArea', { timeout: 15000 });
      assert.deepEqual(await page.evaluate(() => ({ value: document.getElementById('homeAreaInput').value, card: document.getElementById('homeAreaCard').hidden })),
        { value: '', card: true }, 'an empty block over the chooser without a postnr link');
      await page.locator('#chooseNew').scrollIntoViewIfNeeded();
      await tapWhenSettled(page, '#chooseNew');
      await page.waitForSelector('#homeAreaInput');
      await settle(page, 300);
      await underMyMesh(page, 'phone after the chooser');
      assert.deepEqual([t.area.length, t.config], [0, 0], 'Home made a DAGI request before the field was touched');
      // #1326 M2: the field takes a kommune name too, so a text keyboard.
      assert.equal(await page.getAttribute('#homeAreaInput', 'inputmode'), 'text');
      assert.equal(await page.getAttribute('#homeAreaInput', 'autocomplete'), 'off');

      await typeCode(page, '8000', true);
      await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent === '8000 Aarhus C');
      assert.equal(t.config, 1, 'the config, once');
      assert.deepEqual(t.area, [], 'typing sends nothing');
      await find(page, true);
      await waitCard(page, '8000 Aarhus C');
      assert.deepEqual(t.area, ['?postnr=8000']);
      assert.equal((await hashParams(page)).postnr, '8000');
      const top = await page.evaluate(() => document.getElementById('homeAreaCard').getBoundingClientRect().top);
      assert(top >= 0 && top < PHONE.height, 'the card is scrolled into view (top ' + top + ')');
      await noOverflow(page, PHONE.width);
      await bigEnough(page);

      await typeCode(page, '80000', true);
      assert.equal(await hintText(page), 'A postnummer is 4 digits, like 8000');
      assert.equal(await page.getAttribute('#homeAreaInput', 'aria-invalid'), 'true');
      await find(page, true);
      await page.waitForFunction(() => document.getElementById('homeAreaCard').hidden);
      assert.equal((await hashParams(page)).postnr, undefined, 'an invalid code leaves the hash');

      await typeCode(page, '9999', true);
      await find(page, true);
      await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent === 'There is no postnummer 9999');
      assert(!(await cardShown(page)));
      assert.equal((await hashParams(page)).postnr, undefined, 'an unknown code leaves the hash');
      assert.deepEqual(t.area, ['?postnr=8000'], 'no request for 80000 or 9999');

      await typeCode(page, '1200', true);
      await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent.indexOf('(includes 1200)') > 0);
      await find(page, true);
      await waitCard(page, '1050–1473 København K (includes 1200)');
      assert.deepEqual(t.area, ['?postnr=8000', '?postnr=1050'], 'the member asks for its group');
      assert.equal((await hashParams(page)).postnr, '1200');
      const hrefs = await page.evaluate(() => [...document.querySelectorAll('.home-area-links a')].map(a => a.getAttribute('href')));
      assert(hrefs.length === 4 && hrefs.every(h => /[?&]postnr=1050$/.test(h)), JSON.stringify(hrefs));
      assert(await page.evaluate(() => /Nearest repeater: [0-9.]+ km outside the area/.test(document.getElementById('homeAreaCard').textContent)));

      await typeCode(page, '8000', true);
      await find(page, true);
      await waitCard(page, '8000 Aarhus C');
      assert.equal(t.area.length, 2, 'a repeated lookup is served from the client cache');
      await stubCopy(page);
      await tapWhenSettled(page, '.home-area-share');
      await page.waitForFunction(() => window.__copied.length === 1);
      assert.deepEqual(await page.evaluate(() => window.__copied), [BASE + '/p?postnr=8000']);
      assert.equal(await page.textContent('.home-area-share-status'), 'Link copied');
      await shot(page, 'phone-8000-light');

      await tapWhenSettled(page, '.home-area-chip[data-link="map"]');
      await page.waitForFunction(() => location.hash.indexOf('#/map') === 0);
      assert.equal((await hashParams(page)).postnr, '8000');
      await page.waitForFunction(() => window.DagiFilter.getSelected() && window.DagiFilter.getSelected().code === '8000');
      assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), JSON.stringify({ param: 'postnr', code: '8000' }),
        'an onward link applies the filter, as every area link does');
      await ctx.close();
    });

    await step('hidden nodes never leak into the card or the area answer', async () => {
      const ctx = await context(browser, BASE, DESKTOP, { level: 'new' });
      const page = await ctx.newPage();
      track(page);
      let body = '';
      page.on('response', async r => { if (r.url().includes('/api/analytics/dagi-area')) body = await r.text(); });
      await page.goto('/#/home?postnr=8000');
      await waitCard(page, '8000 Aarhus C');
      const stats = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.home-area-stat')].map(s => [s.dataset.stat, s.querySelector('dd').textContent])));
      assert.equal(stats.repeaters, '1 of 1', 'the hidden repeaters are not counted');
      assert.equal(stats.companions, '1');
      const text = await page.evaluate(() => document.body.innerText + document.body.innerHTML);
      for (const s of ['DK1039 Hidden', 'DK1039 Blacklisted', HIDDEN_PK, BLACK_PK, HIDDEN_PK.slice(0, 8), BLACK_PK.slice(0, 8)]) {
        assert(!text.includes(s), 'the page names ' + s);
        assert(!body.includes(s), 'the area answer names ' + s);
      }
      await ctx.close();
    });

    await step('desktop: lookup, Live and Area analytics chips, gaps and gap links, no repeat request on re-render', async () => {
      const ctx = await context(browser, BASE, DESKTOP, { level: 'new' });
      const page = await ctx.newPage();
      track(page);
      const t = watch(page);
      await page.goto('/#/home');
      await page.waitForSelector('#homeAreaInput');
      await typeCode(page, '8000', false);
      // Review: a Home re-render right after Find keeps the lookup. The level
      // toggle rebuilds Home (theme-refresh no longer does, #1248); the
      // lookup comes back from the hash and the in-flight request.
      await page.evaluate(() => {
        window.__areaSlot1039 = document.getElementById('homeAreaSlot');
        document.querySelector('.home-area-form').requestSubmit();
        document.getElementById('toggleLevel').click();
      });
      await waitCard(page, '8000 Aarhus C');
      assert.equal(await hintText(page), 'Showing 8000 Aarhus C', 'the result is announced');
      // A second re-render (the toggle back to the guides): the lookup comes
      // back from the hash and the cache.
      await page.evaluate(() => document.getElementById('toggleLevel').click());
      await waitCard(page, '8000 Aarhus C');
      assert.equal(await page.evaluate(() => window.__areaSlot1039.isConnected), false, 'Home was not re-rendered');
      await settle(page, 300);
      assert.deepEqual(t.area, ['?postnr=8000'], 'one request across a re-render');
      assert.equal(t.config, 1);
      assert.equal(await page.inputValue('#homeAreaInput'), '8000');
      assert(await page.$('.home-area-chip[data-link="start"]'), 'Getting started is offered while the guides show');
      await page.click('.home-area-chip[data-link="live"]');
      await page.waitForFunction(() => location.hash.indexOf('#/live') === 0);
      assert.equal((await hashParams(page)).postnr, '8000');
      await page.goto('/#/home?postnr=8000');
      await waitCard(page, '8000 Aarhus C');
      await page.click('.home-area-chip[data-link="analytics"]');
      await page.waitForFunction(() => location.hash.indexOf('#/analytics') === 0);
      assert.deepEqual(await hashParams(page), { tab: 'dagi-areas', postnr: '8000' });

      await page.goto('/#/home?postnr=7620');
      await waitCard(page, '7620 Lemvig');
      const gaps = await page.evaluate(() => [...document.querySelectorAll('.home-area-gaps li')].map(li => ({ g: li.dataset.gap, t: li.textContent, a: [...li.querySelectorAll('a')].map(a => a.getAttribute('href')) })));
      assert.deepEqual(gaps, [
        { g: 'no-nodes', t: 'No nodes here yet', a: [] },
        { g: 'no-repeater', t: 'No repeater here yet', a: [] },
        { g: 'no-observer', t: 'No observer here yet · Set up an observer', a: [OBS_GUIDE] },
      ]);
      assert(await page.evaluate(() => !document.querySelector('#homeArea a[href^="javascript"]')), 'the javascript: link is dropped');
      assert(await page.evaluate(() => /Klimadatastyrelsen/.test(document.querySelector('#homeAreaCard .dagi-credit').textContent)), 'the DAGI credit');
      assert(await page.evaluate(() => /Danmarks Statistik/.test(document.getElementById('homeAreaCard').textContent)), 'the population credit');
      await ctx.close();
    });

    await step('review: other DAGI params on a Home link still set the site-wide filter', async () => {
      const ctx = await context(browser, BASE, DESKTOP, { level: 'experienced' });
      const page = await ctx.newPage();
      track(page);
      await page.goto('/#/home?kommune=0751');
      await page.waitForSelector('#homeSearch');
      await page.waitForFunction(() => { const s = window.DagiFilter.getSelected(); return s && s.param === 'kommune' && s.code === '0751'; });
      await ctx.close();
    });

    await step('nit 3: #/home?postnr=8000&kommune=0751 applies and saves the kommune, keeps the lookup', async () => {
      const ctx = await context(browser, BASE, DESKTOP, { level: 'experienced' });
      const page = await ctx.newPage();
      track(page);
      await page.goto('/#/home?postnr=8000&kommune=0751');
      await waitCard(page, '8000 Aarhus C');
      await page.waitForFunction(() => { const s = window.DagiFilter.getSelected(); return s && s.param === 'kommune' && s.code === '0751'; });
      assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-dagi-filter'))), { param: 'kommune', code: '0751' });
      assert.equal((await hashParams(page)).postnr, '8000', 'the lookup stays in the hash');
      await ctx.close();
    });

    await step('nit 1: the hint is a polite live region that announces the result', async () => {
      const ctx = await context(browser, BASE, DESKTOP, { level: 'new' });
      const page = await ctx.newPage();
      track(page);
      await page.goto('/#/home?postnr=8000');
      await waitCard(page, '8000 Aarhus C');
      assert.equal(await page.evaluate(() => document.getElementById('homeAreaHint').getAttribute('aria-live')), 'polite');
      assert.equal(await hintText(page), 'Showing 8000 Aarhus C');
      await ctx.close();
    });

    for (const route of ['/api/config/dagi', '/api/analytics/dagi-area']) {
      await step('nit 2: a failed ' + route + ' keeps the link and says "Try again"', async () => {
        const ctx = await context(browser, BASE, DESKTOP, { level: 'experienced' });
        const page = await ctx.newPage();
        // Not tracked: the forced 500 is a console error by design.
        await page.route('**' + route + '*', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }));
        await page.goto('/#/home?postnr=8000');
        await page.waitForFunction(() => /Could not load this area/.test((document.getElementById('homeAreaHint') || {}).textContent || ''), null, { timeout: 15000 });
        assert.equal(await hintText(page), 'Could not load this area. Try again.');
        assert.equal(await page.evaluate(() => document.getElementById('homeAreaInput').getAttribute('aria-invalid')), 'true');
        assert.equal(await cardShown(page), false, 'no card on a failure');
        assert.equal((await hashParams(page)).postnr, '8000', 'the link stays so a reload retries');
        await ctx.close();
      });
    }

    for (const vp of [{ width: 375, height: 560 }, { width: 360, height: 640 }]) {
      await step('nit 4: the gap call to action is a 44 px tap target at ' + vp.width + ' px', async () => {
        const ctx = await context(browser, BASE, vp, { level: 'new' });
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/home?postnr=7620');
        await waitCard(page, '7620 Lemvig');
        const h = await page.evaluate(() => [...document.querySelectorAll('#homeAreaCard .home-area-gap-link')].map(a => Math.round(a.getBoundingClientRect().height)));
        assert(h.length > 0, 'a gap link is shown');
        assert(h.every(x => x >= 44), 'gap links are ' + h.join(',') + ' px tall');
        await ctx.close();
      });
    }

    await step('deep links with an unknown or invalid postnummer: the error, no request, postnr gone', async () => {
      for (const [code, msg] of [['9999', 'There is no postnummer 9999'], ['abc', 'A postnummer is 4 digits, like 8000'], ['80', 'Enter a postnummer (4 digits)']]) {
        const ctx = await context(browser, BASE, DESKTOP, { level: 'experienced' });
        const page = await ctx.newPage();
        track(page);
        const t = watch(page);
        await page.goto('/#/home?postnr=' + code);
        await page.waitForFunction((m) => (document.getElementById('homeAreaHint') || {}).textContent === m, msg);
        assert.deepEqual(t.area, [], code + ' was sent');
        assert.equal((await hashParams(page)).postnr, undefined, code + ' stayed in the hash');
        assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), null);
        await ctx.close();
      }
    });

    for (const theme of ['light', 'dark']) {
      for (const [vp, label] of [[PHONE, 'phone'], [DESKTOP, 'desktop']]) {
        await step(label + ' ' + theme + ': axe finds nothing in the block with the card', async () => {
          const ctx = await context(browser, BASE, vp, { level: 'new', theme });
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/home?postnr=7620');
          await waitCard(page, '7620 Lemvig');
          assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
          await axeClean(page, label + ' ' + theme);
          await noOverflow(page, vp.width);
          await shot(page, label + '-7620-' + theme);
          await ctx.close();
        });
      }
    }

    // One server at a time: on macOS the harness's free-port probe
    // (127.0.0.1) can hand out the port the first server holds on all
    // interfaces, and the browser would then reach the first server.
    await stop(on.child);
    const off = await startServer(serverBin, path.join(scratch, 'off'), {}, SEED, Object.assign({}, CONFIG, { dagi: { enabled: false } }));
    servers.push(off);
    await step('dagi.enabled false: no block and no DAGI request on Home', async () => {
      const ctx = await context(browser, off.base, DESKTOP, { level: 'new' });
      const page = await ctx.newPage();
      track(page);
      const t = watch(page);
      await page.goto('/#/home?postnr=8000');
      await page.waitForSelector('#homeSearch');
      await page.waitForFunction(() => window.MC_DAGI === false);
      await settle(page, 300);
      assert.equal(await page.evaluate(() => !!document.getElementById('homeArea')), false);
      assert.deepEqual([t.area.length, t.config], [0, 0]);
      await ctx.close();
    });

    await step('no console errors', async () => {
      assert.deepEqual(errors.filter(e => !/favicon|ERR_ABORTED/.test(e)), []);
    });
  } finally {
    await browser.close();
    for (const s of servers) await stop(s.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
