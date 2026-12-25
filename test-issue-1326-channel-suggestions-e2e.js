#!/usr/bin/env node
/**
 * E2E (#1326 M4): the Channels page's suggested channels, on a real Go
 * server with the meshguide fixture file.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with
 * meshguideChatsPath pointing at a copy of
 * test-fixtures/channels-meshguide/chats.json, and seeds two GRP_TXT
 * messages: one the ingestor "decoded" as #dk-fyn, and one undecoded whose
 * 2-byte MAC verifies with the key of #dk-sjaelland. Nothing leaves the
 * machine.
 *
 * Asserts (#1791: the block only on an area link):
 *   1. API: channelSuggestions in the client config; 26 meshguide rows;
 *      #dk-fyn counted as decoded, #dk-sjaelland by check value.
 *   2. A plain #/channels, desktop and phone (from Home by real taps): no
 *      block, the channel list first, no /api/known-channels request; on
 *      desktop the catalogue section as before #1326, and opening it lists
 *      no meshguide row.
 *   3. From a cold Home by real taps, 375x560 and 1280x800, light and dark:
 *      Roskilde + Find, "All channels for Roskilde →", the block "Suggested
 *      for Roskilde (3)" with Roskilde's rows only (regional, then national
 *      in the answer's order), no fold or "Show all", 44 px "+ Add" on the
 *      phone, no sideways scroll; + Add opens the channel.
 *   4. ?suggest=kommune:0265 is one ?area= request and nothing else; the
 *      check-value note is visible and last; a menu tap to plain Channels
 *      drops the block with no new request, Back shows it again.
 *   5. While the ?area= answer is on its way: no block and no rows; a failed
 *      answer says so in one line; an area with no channels is one line.
 *   6. Keyboard (review N1): after Enter on "+ Add" the focus is on the
 *      opened channel's row (desktop) or header (phone).
 *   7. ?add= adds a listed name once without and with suggest= and leaves
 *      the hash; an unlisted name adds nothing.
 *   8. An empty channel list: "No channels found", the block only with
 *      suggest=.
 *   9. Off (the client config without channelSuggestions): no block, no
 *      /api/known-channels request, also with suggest=.
 *  10. The #1668 axe rules on the block, light and dark, desktop and phone.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1326-channel-suggestions-e2e.js
 * Optional: E2E_PORT_BASE (default 17300) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '17300';
const { requiredFile, stop } = require('./tests/e2e-1055-live');
const { startServer, waitUsage } = require('./tests/e2e-1326-meshguide');
const axeHarness = require('./test-a11y-axe-1668.js');

const SHOTS = process.env.SCREENSHOT_DIR || '';


let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };

// A fresh context (no stored keys) whose /api/known-channels requests are
// counted; opts.off drops channelSuggestions from the client config,
// opts.noChannels answers /api/channels with an empty list and
// opts.areaRoute handles the ?area= requests.
async function open(browser, base, ctxOpts, hash, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(Object.assign({ colorScheme: opts.dark ? 'dark' : 'light' }, ctxOpts));
  const page = await ctx.newPage();
  const known = [];
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('request', r => { if (/\/api\/known-channels/.test(r.url())) known.push(r.url().replace(base, '')); });
  if (opts.areaRoute) await ctx.route(/\/api\/known-channels\?area=/, opts.areaRoute);
  if (opts.off) {
    await ctx.route('**/api/config/client', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      delete body.channelSuggestions;
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }
  if (opts.noChannels) {
    await ctx.route(/\/api\/channels(\?|$)/, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
  }
  await page.goto(base + '/' + hash, { waitUntil: 'domcontentloaded' });
  return { ctx, page, known, errors };
}

async function dismissHints(page) {
  await page.evaluate(() => document.querySelectorAll('.gesture-hint-dismiss').forEach(b => b.click()));
}

async function shot(page, name) {
  if (!SHOTS) return;
  await settled(page);
  await page.screenshot({ path: path.join(SHOTS, '1791-' + name + '.png') });
}

const BLOCK = '#chList .ch-section-suggested';
const rowSel = (name) => `${BLOCK} .ch-suggest-row[data-suggest-channel="${name}"]`;
const AREA = '#/channels?suggest=kommune:0265';
const AREA_REQ = '/api/known-channels?area=kommune%3A0265';
// Roskilde's rows on this fixture: the regional channel, then the national
// ones in the ?area= answer's order (checked against the API in step 1).
const ROSKILDE = ['#dk-sjaelland', '#danmark', '#dk'];

// The page fades in; colours are read once every animation has finished.
async function settled(page) {
  await page.waitForFunction(() => document.getAnimations()
    .filter(a => a.effect && a.effect.getComputedTiming().iterations !== Infinity)
    .every(a => a.playState !== 'running'), null, { timeout: 10000 });
}

// A real tap on a settled, scrolled-into-view element.
async function tap(page, sel) {
  await settled(page);
  await page.locator(sel).first().scrollIntoViewIfNeeded();
  await page.tap(sel);
}

async function waitBlock(page) {
  await page.waitForSelector(BLOCK + ' .ch-suggest-row', { state: 'attached', timeout: 15000 });
}

// The block's state, or null when there is none.
function blockState(page) {
  return page.evaluate(() => {
    const b = document.querySelector('#chList .ch-section-suggested');
    const list = document.getElementById('chList');
    if (!b) return null;
    const head = b.querySelector('.ch-section-header');
    return {
      first: list.firstElementChild === b,
      secs: [...list.children].map(s => s.getAttribute('data-section')).filter(Boolean),
      title: head ? head.textContent : null,
      rows: [...b.querySelectorAll('.ch-suggest-row')].map(r => r.getAttribute('data-suggest-channel')),
      buttons: [...b.querySelectorAll('button')].filter(x => !x.classList.contains('ch-suggest-add')).map(x => x.className),
      line: (b.querySelector('.ch-section-empty') || {}).textContent || null,
      sw: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    };
  });
}

async function axeCheck(page, route) {
  await settled(page);
  const allowlist = axeHarness.loadAllowlist();
  const r = await new AxeBuilder({ page }).include(BLOCK).withRules(axeHarness.RULES_DESKTOP).analyze();
  const net = [];
  for (const v of r.violations) for (const node of v.nodes) {
    const mv = axeHarness.matchViolation(route, v.id, node, allowlist);
    if (!(mv.allowed && !mv.overflow)) net.push(v.id + ' ' + JSON.stringify(node.target));
  }
  assert.deepEqual(net, [], 'axe net violations');
  assert(r.passes.some(v => v.id === 'color-contrast'), 'axe checked the block\'s contrast');
}

const stored = (page) => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}')));
const headerIs = (page, name) => page.waitForFunction((n) => {
  const h = document.querySelector('#chHeader .ch-header-text');
  return h && h.textContent.indexOf(n) !== -1;
}, name, { timeout: 15000 });

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1326-m4-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1326 M4 channel suggestions E2E on ' + srv.base);
  try {
    await step('API: suggestions on, 26 rows, decoded and check-value counts', async () => {
      const cfg = await (await fetch(srv.base + '/api/config/client')).json();
      assert.equal(cfg.channelSuggestions, true);
      const body = await waitUsage(srv.base);
      const mg = body.entries.filter(e => e.source === 'meshguide');
      assert.equal(mg.length, 26);
      const by = Object.fromEntries(mg.map(e => [e.channel, e]));
      assert.equal(by['#dk-fyn'].usage.method, 'decoded');
      assert.equal(by['#dk-sjaelland'].usage.method, 'mac');
    });

    await step('API: Roskilde\'s ?area= answer holds the expected rows', async () => {
      const area = await (await fetch(srv.base + AREA_REQ)).json();
      assert.equal(area.areaName, 'Roskilde');
      assert.deepEqual(area.entries.map(e => e.channel).slice().sort(), ROSKILDE.slice().sort());
      assert.deepEqual(area.entries.filter(e => e.national).map(e => e.channel), ROSKILDE.slice(1));
    });

    await step('plain #/channels on desktop: no block, the list first, no /api/known-channels request', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, DESKTOP, '#/channels');
      await page.waitForSelector('#chList .ch-section-network', { timeout: 15000 });
      await page.waitForTimeout(1500);
      const st = await page.evaluate(() => ({
        block: !!document.querySelector('.ch-section-suggested'),
        secs: [...document.querySelectorAll('#chList > .ch-section')].map(s => s.getAttribute('data-section')),
        catalogue: (document.querySelector('#chCatalogueToggle') || {}).textContent || null,
      }));
      assert.equal(st.block, false);
      assert.equal(st.secs[0], 'network', JSON.stringify(st.secs));
      assert(/Known channels \(catalogue\)/.test(st.catalogue), String(st.catalogue));
      assert.deepEqual(known, [], 'a plain visit asks for nothing it did not ask for before #1326');
      await shot(page, 'desktop-plain');
      // Opening the catalogue loads the list; the meshguide rows stay out.
      await page.click('#chCatalogueToggle');
      await page.waitForFunction(() => !/Loading/.test(document.getElementById('chCatalogueBody').textContent), null, { timeout: 15000 });
      const cat = await page.evaluate(() => ({ body: document.getElementById('chCatalogueBody').textContent.trim(),
        mg: document.querySelectorAll('#chCatalogueBody [data-channel="#dk-fyn"], #chList .ch-suggest-row').length }));
      assert.equal(cat.mg, 0, 'no meshguide row in the catalogue');
      assert.equal(cat.body, 'No catalogue entries');
      assert.deepEqual(known, ['/api/known-channels']);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('plain Channels on the phone by real taps from Home: no block, the list first, no request', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, PHONE, '#/home');
      await page.waitForTimeout(1200);
      await dismissHints(page);
      await tap(page, '.bottom-nav [data-route="channels"]');
      await page.waitForSelector('#chList .ch-row', { state: 'visible', timeout: 15000 });
      await page.waitForTimeout(1500);
      const st = await page.evaluate(() => ({ block: !!document.querySelector('.ch-section-suggested'),
        first: document.getElementById('chList').firstElementChild.className }));
      assert.equal(st.block, false);
      assert(/\bch-row\b/.test(st.first), st.first);
      assert.deepEqual(known, []);
      await shot(page, 'phone-plain');
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    for (const [c, w, label] of [[PHONE, 375, 'phone 375x560'], [DESKTOP, 1280, 'desktop 1280x800']]) {
      for (const dark of [false, true]) {
        await step(`${label} ${dark ? 'dark' : 'light'}, real taps from a cold Home: Roskilde, All channels, the area's block, + Add opens`, async () => {
          const { ctx, page, known, errors } = await open(browser, srv.base, c, '#/home', { dark });
          const press = c === PHONE ? (sel) => tap(page, sel) : async (sel) => { await settled(page); await page.click(sel); };
          await page.waitForSelector('#homeAreaInput', { state: 'visible', timeout: 15000 });
          await page.waitForTimeout(1000);
          await dismissHints(page);
          await press('#homeAreaInput');
          await page.keyboard.type('Roskilde', { delay: 20 });
          await press('.home-area-find');
          await page.waitForSelector('#homeAreaCard .ch-suggest-all', { state: 'visible', timeout: 15000 });
          await press('#homeAreaCard .ch-suggest-all');
          await waitBlock(page);
          await dismissHints(page);
          const st = await blockState(page);
          assert.equal(st.title, 'Suggested for Roskilde (3)');
          assert.deepEqual(st.rows, ROSKILDE, 'the area\'s rows only');
          assert.deepEqual(st.buttons, [], 'no fold and no Show all');
          if (c === PHONE) assert(st.first, 'the block is first on the phone');
          else assert(st.secs.indexOf('suggested') < st.secs.indexOf('network'), JSON.stringify(st.secs));
          assert(st.sw <= w, 'sideways scroll: ' + st.sw);
          if (c === PHONE) {
            const small = await page.$$eval(BLOCK + ' .ch-suggest-add', (bs) => bs.map(b => b.getBoundingClientRect()).filter(r => r.width < 44 || r.height < 44).length);
            assert.equal(small, 0, '+ Add under 44 px');
          }
          assert.equal(known.filter(u => !/area=kommune%3A0265/.test(u)).length, 0, JSON.stringify(known));
          await shot(page, `${c === PHONE ? 'phone' : 'desktop'}-${dark ? 'dark' : 'light'}-area`);
          await press(rowSel('#dk-sjaelland') + ' .ch-suggest-add');
          await headerIs(page, '#dk-sjaelland');
          if (c === PHONE) await page.waitForFunction(() => document.querySelector('.ch-layout').classList.contains('ch-detail-open'), null, { timeout: 15000 });
          assert.deepEqual(await stored(page), ['#dk-sjaelland']);
          assert.deepEqual(errors, []);
          await ctx.close();
        });
      }
    }

    await step('?suggest= is one ?area= request; menu tap to plain Channels drops the block, Back shows it', async () => {
      for (const [c, nav] of [[DESKTOP, '.top-nav [data-route="channels"], .nav-links [data-route="channels"]'], [PHONE, '.bottom-nav [data-route="channels"]']]) {
        const { ctx, page, known, errors } = await open(browser, srv.base, c, AREA);
        await waitBlock(page);
        await dismissHints(page);
        assert.deepEqual(known, [AREA_REQ]);
        // #dk-sjaelland was counted by check value: the note, visible and last.
        const n = await page.evaluate(() => {
          const body = document.querySelector('#chList .ch-section-suggested .ch-suggest-body');
          const el = body && body.querySelector('.ch-suggest-note');
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return { text: el.textContent, last: body.lastElementChild === el, h: r.height };
        });
        assert(n && /nothing is decrypted/.test(n.text) && n.last && n.h > 0, JSON.stringify(n));
        if (c === PHONE) await tap(page, nav); else await page.click(nav);
        await page.waitForFunction(() => location.hash === '#/channels', null, { timeout: 5000 });
        await page.waitForSelector('#chList .ch-row, #chList .ch-section-network', { timeout: 15000 });
        await page.waitForTimeout(800);
        assert.equal(await blockState(page), null, 'no block on plain Channels');
        await page.goBack();
        await waitBlock(page);
        assert.deepEqual((await blockState(page)).rows, ROSKILDE);
        assert.equal(known.filter(u => u === '/api/known-channels').length, 0, JSON.stringify(known));
        assert.deepEqual(errors, []);
        await ctx.close();
      }
    });

    await step('loading and failure show no list; an area with no channels is one line', async () => {
      let release;
      const gate = new Promise(r => { release = r; });
      let o = await open(browser, srv.base, DESKTOP, AREA, { areaRoute: async (route) => { await gate; await route.continue(); } });
      await o.page.waitForSelector('#chList .ch-section-network', { timeout: 15000 });
      await o.page.waitForTimeout(1000);
      assert.equal(await o.page.locator('#chList .ch-suggest-row, ' + BLOCK).count(), 0, 'nothing while the answer is on its way');
      release();
      await waitBlock(o.page);
      assert.deepEqual((await blockState(o.page)).rows, ROSKILDE);
      await o.ctx.close();

      o = await open(browser, srv.base, DESKTOP, AREA, { areaRoute: (route) => route.fulfill({ status: 500, body: 'x' }) });
      await o.page.waitForSelector(BLOCK, { timeout: 15000 });
      let st = await blockState(o.page);
      assert.deepEqual(st.rows, []);
      assert.equal(st.title, null);
      assert.equal(st.line, 'Suggestions for this area could not be loaded.');
      assert.deepEqual(o.known.filter(u => u === '/api/known-channels'), []);
      assert.deepEqual(o.errors, []);
      await o.ctx.close();

      o = await open(browser, srv.base, PHONE, AREA, { areaRoute: (route) => route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ areaName: 'Testby', entries: [], meshguide: { kept: 26 } }) }) });
      await o.page.waitForSelector(BLOCK, { timeout: 15000 });
      st = await blockState(o.page);
      assert.deepEqual(st.rows, []);
      assert.equal(st.title, null);
      assert.equal(st.line, 'No suggested channels for Testby.');
      assert.equal(await o.page.locator(BLOCK + ' *').count(), 1, 'one line, no empty box');
      await shot(o.page, 'phone-empty-area');
      assert.deepEqual(o.errors, []);
      await o.ctx.close();
    });

    // Review N1: the focus never falls to <body> after "+ Add".
    await step('keyboard: focus after + Add (desktop and phone)', async () => {
      const activeInfo = (page) => page.evaluate(() => {
        const a = document.activeElement;
        return { tag: a ? a.tagName : null, dataHash: a && a.getAttribute ? a.getAttribute('data-hash') : null,
          header: !!(a && a.closest && a.closest('#chHeader')), text: a ? a.textContent.trim().slice(0, 60) : '' };
      });
      let o = await open(browser, srv.base, DESKTOP, AREA);
      await o.page.waitForSelector(rowSel('#danmark'), { state: 'visible', timeout: 15000 });
      await o.page.focus(rowSel('#danmark') + ' .ch-suggest-add');
      await o.page.keyboard.press('Enter');
      await headerIs(o.page, '#danmark');
      await o.page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 5000 }).catch(() => {});
      let a = await activeInfo(o.page);
      const selHash = await o.page.evaluate(() => decodeURIComponent(location.hash.replace(/^#\/channels\//, '').split('?')[0]));
      assert.equal(a.dataHash, selHash, 'desktop focus after + Add: ' + JSON.stringify(a));
      assert(/#danmark/.test(a.text), JSON.stringify(a));
      assert.deepEqual(o.errors, []);
      await o.ctx.close();

      o = await open(browser, srv.base, PHONE, AREA);
      await o.page.waitForSelector(rowSel('#danmark'), { state: 'visible', timeout: 15000 });
      await dismissHints(o.page);
      await o.page.focus(rowSel('#danmark') + ' .ch-suggest-add');
      await o.page.keyboard.press('Enter');
      await o.page.waitForFunction(() => document.querySelector('.ch-layout').classList.contains('ch-detail-open'), null, { timeout: 15000 });
      await headerIs(o.page, '#danmark');
      await o.page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 5000 }).catch(() => {});
      a = await activeInfo(o.page);
      assert(a.header && /#danmark/.test(a.text), 'phone focus after + Add: ' + JSON.stringify(a));
      assert.deepEqual(o.errors, []);
      await o.ctx.close();
    });

    await step('?add= adds a listed name once, without and with suggest=; an unlisted name adds nothing', async () => {
      for (const [hash, want] of [['#/channels?add=%23dk-fyn', ['/api/known-channels']],
        ['#/channels?suggest=kommune:0265&add=%23dk-fyn', ['/api/known-channels', AREA_REQ]]]) {
        const o = await open(browser, srv.base, DESKTOP, hash);
        await headerIs(o.page, '#dk-fyn');
        assert(!/add=/.test(await o.page.evaluate(() => location.hash)));
        assert.deepEqual(await stored(o.page), ['#dk-fyn']);
        assert.deepEqual(o.known.slice().sort(), want, hash);
        assert.deepEqual(o.errors, []);
        await o.ctx.close();
      }
      const o = await open(browser, srv.base, DESKTOP, '#/channels?add=%23secret');
      await o.page.waitForFunction(() => !/add=/.test(location.hash), null, { timeout: 15000 });
      await o.page.waitForTimeout(500);
      assert.deepEqual(await stored(o.page), []);
      assert.equal(await o.page.textContent('#chHeader .ch-header-text'), 'Select a channel');
      assert.equal(await blockState(o.page), null, 'no block without suggest=');
      assert.deepEqual(o.errors, []);
      await o.ctx.close();
    });

    await step('empty channel list: "No channels found", the block only with suggest=', async () => {
      for (const c of [DESKTOP, PHONE]) {
        let o = await open(browser, srv.base, c, '#/channels', { noChannels: true });
        await o.page.waitForSelector('#chList .ch-empty', { timeout: 15000 });
        await o.page.waitForTimeout(1000);
        assert.equal(await blockState(o.page), null);
        assert.deepEqual(o.known, []);
        await o.ctx.close();
        o = await open(browser, srv.base, c, AREA, { noChannels: true });
        await waitBlock(o.page);
        assert.equal(await o.page.textContent('#chList .ch-empty'), 'No channels found');
        assert.deepEqual(o.errors, []);
        await o.ctx.close();
      }
    });

    await step('off: no block, no /api/known-channels request, also with suggest=', async () => {
      for (const c of [DESKTOP, PHONE]) for (const hash of ['#/channels', AREA]) {
        const { ctx, page, known, errors } = await open(browser, srv.base, c, hash, { off: true });
        await page.waitForSelector('#chList .ch-row, #chList .ch-item', { timeout: 15000 });
        await page.waitForTimeout(1000);
        const st = await page.evaluate(() => ({
          block: !!document.querySelector('.ch-section-suggested'),
          catalogue: (document.querySelector('#chCatalogueToggle') || {}).textContent || null,
        }));
        assert.equal(st.block, false);
        assert.deepEqual(known, []);
        if (c === DESKTOP) assert(/Known channels \(catalogue\)/.test(st.catalogue), String(st.catalogue));
        else assert.equal(st.catalogue, null);
        assert.deepEqual(errors, []);
        await ctx.close();
      }
    });

    await step('axe (#1668 rules) on the block: light and dark, desktop and phone', async () => {
      for (const c of [DESKTOP, PHONE]) for (const dark of [false, true]) {
        const { ctx, page } = await open(browser, srv.base, c, AREA, { dark });
        await waitBlock(page);
        if (dark) await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
        await axeCheck(page, '/channels');
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
