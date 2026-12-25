#!/usr/bin/env node
/**
 * E2E (#1326 M5): channels on the Home area card, on a real Go server with
 * the meshguide fixture file (tests/e2e-1326-meshguide.js: a migrated copy
 * of the fixture, meshguideChatsPath set, one decoded #dk-fyn and one
 * check-value #dk-sjaelland message seeded). Nothing leaves the machine.
 *
 * Asserts:
 *   1. API: /api/known-channels?area=kommune:0265 lists #dk-sjaelland and
 *      the two national channels.
 *   2. Phone 375x560 and 360x640 with touch, cold start on #/home, real
 *      taps: no /api/known-channels request before a lookup; "Roskilde" +
 *      Find shows the card with "Channels here", #dk-sjaelland (scope and
 *      usage, with the visible check-value note), the "Whole country" line
 *      and "All channels for Roskilde →";
 *      one ?area=kommune:0265 request; 44 px targets; no sideways scroll;
 *      + Add opens the channel on Channels (add= gone from the hash); Back
 *      shows the card again with "Added" and no second ?area= request.
 *   3. Desktop 1280x800, #/home?findKommune=0265: the same list; the
 *      national "#dk" opens on the first click and adds on the second.
 *   4. "All channels for Roskilde →" opens Channels with "Suggested for
 *      Roskilde" and Roskilde's rows only (#1791).
 *   5. Lolland (no local channel): the empty text and the national line.
 *   6. Off (the client config without channelSuggestions): the card shows,
 *      no /api/known-channels request, and its DOM equals the "on" card's
 *      DOM with the channel list taken out; its shape is pinned to master's
 *      card (review N4).
 *   Review fixes: a list 5 s late leaves the card shown within the grace
 *   without it, and is never drawn, also not over a newer lookup (F2); a
 *   503 is one request (N1); a meshguide file not loaded or a malformed
 *   answer gives no list at all (F3); the national "+ Add #dk" is 44 px on
 *   phones (N5); the triangle is not in the national names (N2).
 *   7. DAGI off: no area block, no /api/known-channels request.
 *   8. The #1668 axe rules on the card with the list, light and dark,
 *      desktop and phone.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1326-home-channels-e2e.js
 * Optional: E2E_PORT_BASE (default 17340) is the first port tried;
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
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '17340';
const { requiredFile, stop } = require('./tests/e2e-1055-live');
const { startServer, waitUsage } = require('./tests/e2e-1326-meshguide');
const axeHarness = require('./test-a11y-axe-1668.js');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONES = [
  { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
];
const LIST = '#homeAreaCard .ch-suggest-area';
const rowSel = (name) => `${LIST} .ch-suggest-row[data-suggest-channel="${name}"]`;
const natSel = (name) => `${LIST} .ch-suggest-national-item[data-suggest-channel="${name}"]`;
const AREA_REQ = '/api/known-channels?area=kommune%3A0265';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// A fresh context (no stored keys, no saved level) whose /api/known-channels
// requests are counted. opts.off drops channelSuggestions from the client
// config; opts.dagiOff sets dagi false in it; opts.areaRoute handles the
// ?area= requests (a delay, a 503, another answer).
async function open(browser, base, ctxOpts, hash, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(Object.assign({ colorScheme: opts.dark ? 'dark' : 'light' }, ctxOpts));
  const page = await ctx.newPage();
  const known = [];
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('request', r => { if (/\/api\/known-channels/.test(r.url())) known.push(r.url().replace(base, '')); });
  if (opts.areaRoute) await ctx.route(/\/api\/known-channels\?area=/, opts.areaRoute);
  if (opts.off || opts.dagiOff) {
    await ctx.route('**/api/config/client', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      if (opts.off) delete body.channelSuggestions;
      if (opts.dagiOff) body.dagi = false;
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }
  await page.goto(base + '/' + hash, { waitUntil: 'domcontentloaded' });
  return { ctx, page, known, errors };
}

async function settled(page) {
  await page.waitForFunction(() => document.getAnimations()
    .filter(a => a.effect && a.effect.getComputedTiming().iterations !== Infinity)
    .every(a => a.playState !== 'running'), null, { timeout: 10000 });
}

async function dismissHints(page) {
  await page.evaluate(() => document.querySelectorAll('.gesture-hint-dismiss').forEach(b => b.click()));
}

// A real tap on a settled, scrolled-into-view element.
async function tap(page, sel) {
  await settled(page);
  await page.locator(sel).first().scrollIntoViewIfNeeded();
  await page.tap(sel);
}

async function shot(page, name, sel) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await settled(page);
  if (sel) await page.locator(sel).first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, '1326-m5-' + name + '.png') });
}

async function waitCard(page, title) {
  await page.waitForFunction((t) => {
    const e = document.querySelector('#homeAreaCard:not([hidden]) .home-area-title');
    return e && e.textContent === t;
  }, title, { timeout: 15000 });
}

async function listState(page) {
  return page.evaluate((LIST) => {
    const b = document.querySelector(LIST);
    if (!b) return null;
    return {
      title: b.querySelector('.ch-suggest-area-title').textContent,
      rows: [...b.querySelectorAll('.ch-suggest-row')].map(r => r.getAttribute('data-suggest-channel')),
      rowText: [...b.querySelectorAll('.ch-suggest-row')].map(r => r.textContent),
      adds: [...b.querySelectorAll('.ch-suggest-row .ch-suggest-add')].map(a => a.getAttribute('href')),
      national: [...b.querySelectorAll('.ch-suggest-national-item')].map(d => d.getAttribute('data-suggest-channel')),
      natLabel: (b.querySelector('.ch-suggest-national-label') || {}).textContent || null,
      empty: (b.querySelector('.ch-suggest-empty') || {}).textContent || null,
      all: [b.querySelector('.ch-suggest-all').textContent, b.querySelector('.ch-suggest-all').getAttribute('href')],
    };
  }, LIST);
}

async function bigEnough(page, sel) {
  const small = await page.evaluate((s) => [...document.querySelectorAll(s)]
    .filter(e => e.offsetParent !== null)
    .map(e => { const r = e.getBoundingClientRect(); return { t: e.textContent.trim(), w: r.width, h: r.height }; })
    .filter(r => r.w < 44 || r.h < 44), sel);
  assert.deepEqual(small, [], 'targets under 44 px');
}

async function noOverflow(page, width) {
  const sw = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
  assert(sw <= width, 'page is ' + sw + ' px wide at ' + width);
}

async function axeCheck(page, route) {
  await settled(page);
  const allowlist = axeHarness.loadAllowlist();
  const r = await new AxeBuilder({ page }).include(LIST).withRules(axeHarness.RULES_DESKTOP).analyze();
  const net = [];
  for (const v of r.violations) for (const node of v.nodes) {
    const mv = axeHarness.matchViolation(route, v.id, node, allowlist);
    if (!(mv.allowed && !mv.overflow)) net.push(v.id + ' ' + JSON.stringify(node.target));
  }
  assert.deepEqual(net, [], 'axe net violations');
  assert(r.passes.some(v => v.id === 'color-contrast'), 'axe checked the list\'s contrast');
}

// The card's markup, with the channel list taken out when dropList.
const cardHTML = (page, dropList) => page.evaluate((drop) => {
  const c = document.getElementById('homeAreaCard').cloneNode(true);
  if (drop) c.querySelectorAll('.ch-suggest-area').forEach(e => e.remove());
  return c.outerHTML;
}, dropList);

// The card's shape: its children, stats and onward links.
const cardShape = (page) => page.evaluate(() => {
  const c = document.getElementById('homeAreaCard');
  return {
    children: [...c.children].map(e => e.tagName.toLowerCase() + '.' + e.className),
    stats: [...c.querySelectorAll('.home-area-stat')].map(e => e.dataset.stat),
    links: [...c.querySelectorAll('.home-area-links [data-link]')].map(e => e.dataset.link),
  };
});
// Roskilde's card on this fixture, as master draws it without channels.
const OFF_SHAPE = {
  children: ['div.home-area-head', 'dl.home-area-stats', 'ul.home-area-gaps', 'p.home-area-unpositioned',
    'nav.home-area-links', 'span.home-area-share-status', 'div.dagi-credit', 'p.analytics-dagi-pop-credit text-muted'],
  stats: ['repeaters', 'companions', 'rooms', 'observers', 'heard', 'relayed'],
  links: ['map', 'live', 'nodes', 'analytics', 'share'],
};

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1326-m5-'));
  const srv = await startServer(serverBin, dir);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1326 M5 channels on the Home area card E2E on ' + srv.base);
  try {
    await step('API: ?area=kommune:0265 lists #dk-sjaelland and the national channels', async () => {
      await waitUsage(srv.base);
      const body = await (await fetch(srv.base + AREA_REQ)).json();
      const names = body.entries.map(e => e.channel);
      assert(names.includes('#dk-sjaelland') && names.includes('#dk') && names.includes('#danmark'), JSON.stringify(names));
      assert.equal(body.areaName, 'Roskilde');
    });

    for (const ph of PHONES) {
      const w = ph.viewport.width, h = ph.viewport.height;
      await step(`phone ${w}x${h} by real taps: Home, Roskilde, the list, + Add opens the channel, Back shows Added`, async () => {
        const { ctx, page, known, errors } = await open(browser, srv.base, ph, '#/home');
        await page.waitForSelector('#homeAreaInput', { state: 'visible', timeout: 15000 });
        await page.waitForTimeout(1000);
        await dismissHints(page);
        assert.deepEqual(known, [], 'no /api/known-channels request before a lookup');
        await tap(page, '#homeAreaInput');
        await page.keyboard.type('Roskilde', { delay: 20 });
        await tap(page, '.home-area-find');
        await waitCard(page, 'Roskilde (kommune)');
        await page.waitForSelector(rowSel('#dk-sjaelland'), { state: 'attached', timeout: 15000 });
        const st = await listState(page);
        assert.equal(st.title, 'Channels here');
        assert.deepEqual(st.rows, ['#dk-sjaelland']);
        assert(/dk-sjl/.test(st.rowText[0]) && /1 message in \d+ days?/.test(st.rowText[0]), st.rowText[0]);
        assert.deepEqual(st.adds, ['#/channels?add=%23dk-sjaelland']);
        assert.equal(st.natLabel, 'Whole country:');
        assert.deepEqual(st.national.slice().sort(), ['#danmark', '#dk']);
        assert.equal(st.empty, null);
        assert.deepEqual(st.all, ['All channels for Roskilde →', '#/channels?suggest=kommune%3A0265']);
        assert.deepEqual(known, [AREA_REQ], 'one ?area= request for the lookup');
        // #dk-sjaelland was counted by check value: the visible explanation.
        assert(/nothing is decrypted/.test(await page.textContent(`${LIST} .ch-suggest-note`)), 'check-value note');
        await page.locator(LIST).scrollIntoViewIfNeeded();
        await bigEnough(page, `${LIST} .ch-suggest-add, ${LIST} .ch-suggest-national-name, ${LIST} .ch-suggest-all`);
        await noOverflow(page, w);
        await shot(page, `phone-${w}x${h}`, LIST);
        // Review N5: the national menu's "+ Add #dk", once a tap opens it.
        await tap(page, natSel('#dk') + ' summary');
        await page.waitForSelector(natSel('#dk') + ' .ch-suggest-add', { state: 'visible' });
        await bigEnough(page, natSel('#dk') + ' .ch-suggest-add');
        await noOverflow(page, w);
        await tap(page, rowSel('#dk-sjaelland') + ' .ch-suggest-add');
        await page.waitForFunction(() => {
          const l = document.querySelector('.ch-layout');
          const hd = document.querySelector('#chHeader .ch-header-text');
          return l && l.classList.contains('ch-detail-open') && hd && /#dk-sjaelland/.test(hd.textContent);
        }, null, { timeout: 15000 });
        const ch = await page.evaluate(() => ({ hash: location.hash,
          stored: Object.keys(JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}')) }));
        assert(!/add=/.test(ch.hash) && /^#\/channels\//.test(ch.hash), ch.hash);
        assert.deepEqual(ch.stored, ['#dk-sjaelland']);
        await shot(page, `phone-${w}x${h}-opened`);
        await page.goBack();
        await waitCard(page, 'Roskilde (kommune)');
        await page.waitForSelector(rowSel('#dk-sjaelland') + ' .ch-suggest-added', { state: 'attached', timeout: 15000 });
        assert.equal(await page.evaluate(() => location.hash), '#/home?findKommune=0265');
        await noOverflow(page, w);
        // Channels asked for its full list once; the card's answer came from
        // the page's 60 s cache.
        assert.deepEqual(known.filter(u => /area=/.test(u)), [AREA_REQ], 'no second ?area= request');
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }

    await step('desktop 1280x800: the list; national #dk opens on the first click, adds on the second', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, DESKTOP, '#/home?findKommune=0265');
      await waitCard(page, 'Roskilde (kommune)');
      await page.waitForSelector(rowSel('#dk-sjaelland'), { state: 'visible', timeout: 15000 });
      const st = await listState(page);
      assert.deepEqual(st.rows, ['#dk-sjaelland']);
      assert.deepEqual(known, [AREA_REQ]);
      await noOverflow(page, 1280);
      await shot(page, 'desktop', LIST);
      assert.equal(await page.isVisible(natSel('#dk') + ' .ch-suggest-add'), false, 'closed before the first click');
      // Review N2: the triangle is decoration, not part of the name.
      const names = await page.locator(`${LIST} .ch-suggest-national`).ariaSnapshot();
      assert(!/[\u25B8\u25BE]/.test(names), 'no triangle in the accessible names:\n' + names);
      assert(/"?#dk"?/.test(names) && /"?#danmark"?/.test(names), names);
      await page.click(natSel('#dk') + ' summary');
      await page.waitForSelector(natSel('#dk') + ' .ch-suggest-add', { state: 'visible' });
      assert.equal(await page.textContent(natSel('#dk') + ' .ch-suggest-add'), '+ Add #dk');
      await shot(page, 'desktop-national-open', LIST);
      await page.click(natSel('#dk') + ' .ch-suggest-add');
      await page.waitForFunction(() => /#dk\b/.test((document.querySelector('#chHeader .ch-header-text') || {}).textContent || ''), null, { timeout: 15000 });
      const stored = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('corescope_channel_keys') || '{}')));
      assert.deepEqual(stored, ['#dk']);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('"All channels for Roskilde →" opens Channels with "Suggested for Roskilde"', async () => {
      const { ctx, page, errors } = await open(browser, srv.base, DESKTOP, '#/home?findKommune=0265');
      await page.waitForSelector(`${LIST} .ch-suggest-all`, { state: 'visible', timeout: 15000 });
      await page.click(`${LIST} .ch-suggest-all`);
      await page.waitForFunction(() => /Suggested for Roskilde/.test((document.querySelector('#chList .ch-section-suggested .ch-section-header') || {}).textContent || ''), null, { timeout: 15000 });
      const rows = await page.$$eval('#chList .ch-section-suggested .ch-suggest-row', rs => rs.map(r => r.getAttribute('data-suggest-channel')));
      // #1791: Roskilde's rows only, not the whole list.
      assert.deepEqual(rows, ['#dk-sjaelland', '#danmark', '#dk']);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('Lolland, no local channel: the empty text and the national line', async () => {
      const { ctx, page, errors } = await open(browser, srv.base, PHONES[0], '#/home?findKommune=0360');
      await waitCard(page, 'Lolland (kommune)');
      await page.waitForSelector(`${LIST} .ch-suggest-empty`, { state: 'attached', timeout: 15000 });
      const st = await listState(page);
      assert.equal(st.empty, 'No local channel listed for Lolland yet.');
      assert.deepEqual(st.rows, []);
      assert.deepEqual(st.national.slice().sort(), ['#danmark', '#dk']);
      assert.deepEqual(st.all, ['All channels for Lolland →', '#/channels?suggest=kommune%3A0360']);
      await shot(page, 'phone-empty', LIST);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    // Review F2: the card never waits long on its list. Roskilde's list
    // answers 5 s late: the card shows within the grace without it; a
    // second lookup (Lolland) overtakes, and the late Roskilde list is
    // never drawn.
    await step('slow list: the card shows without it; a late list is never drawn, a newer lookup keeps its own', async () => {
      const LATE_MS = 5000;
      const { ctx, page, known, errors } = await open(browser, srv.base, DESKTOP, '#/home', {
        areaRoute: async (route) => {
          if (/kommune%3A0265/.test(route.request().url())) await new Promise(r => setTimeout(r, LATE_MS));
          try { await route.continue(); } catch (_) { /* the page closed */ }
        },
      });
      await page.waitForSelector('#homeAreaInput', { state: 'visible', timeout: 15000 });
      await page.fill('#homeAreaInput', 'Roskilde');
      const t0 = Date.now();
      await page.click('.home-area-find');
      await waitCard(page, 'Roskilde (kommune)');
      const shownMs = Date.now() - t0;
      assert(shownMs < 3500, 'card shown after ' + shownMs + ' ms, with the list ' + LATE_MS + ' ms late');
      assert.equal(await page.locator(LIST).count(), 0, 'no list for the late answer');
      await page.fill('#homeAreaInput', 'Lolland');
      await page.click('.home-area-find');
      await waitCard(page, 'Lolland (kommune)');
      await page.waitForSelector(`${LIST} .ch-suggest-empty`, { state: 'attached', timeout: 15000 });
      await page.waitForTimeout(Math.max(0, LATE_MS + 800 - (Date.now() - t0)));
      assert.equal(await page.textContent('#homeAreaCard .home-area-title'), 'Lolland (kommune)');
      assert.equal(await page.locator(rowSel('#dk-sjaelland')).count(), 0, 'no Roskilde row on the Lolland card');
      assert.equal((await listState(page)).empty, 'No local channel listed for Lolland yet.');
      assert.deepEqual(known, [AREA_REQ, '/api/known-channels?area=kommune%3A0360']);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    // Review N1: a 503 is not retried (retry503: false); the card shows
    // without the list and no second request follows.
    await step('503 on the list: one request, the card without the list', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, DESKTOP, '#/home?findKommune=0265', {
        areaRoute: (route) => route.fulfill({ status: 503, headers: { 'Retry-After': '1' }, contentType: 'application/json', body: '{"error":"warming up"}' }),
      });
      await waitCard(page, 'Roskilde (kommune)');
      await page.waitForTimeout(2500);
      assert.equal(await page.locator(LIST).count(), 0, 'no list');
      assert.deepEqual(known, [AREA_REQ], 'one request, no retry');
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    // Review F3: the meshguide file not loaded (the server's answer for a
    // missing or refused file) or a malformed answer: no list at all, never
    // "No local channel".
    await step('file not loaded, or a malformed answer: no list at all', async () => {
      const variants = {
        missing: (b) => ({ ...b, entries: [], meshguide: { loadedAt: '0001-01-01T00:00:00Z', fileModifiedAt: '0001-01-01T00:00:00Z', rows: 0, kept: 0, generated: 0, rejected: 0, refused: 1, lastRefusal: 'missing' } }),
        malformed: (b) => ({ ...b, entries: { a: 1 } }),
      };
      for (const [name, change] of Object.entries(variants)) {
        const { ctx, page, known, errors } = await open(browser, srv.base, PHONES[0], '#/home?findKommune=0265', {
          areaRoute: async (route) => {
            const res = await route.fetch();
            await route.fulfill({ response: res, body: JSON.stringify(change(await res.json())) });
          },
        });
        await waitCard(page, 'Roskilde (kommune)');
        await page.waitForTimeout(800);
        assert.equal(await page.locator(LIST).count(), 0, name + ': no list');
        assert.equal(await page.locator('#homeAreaCard .ch-suggest-empty').count(), 0, name + ': no empty text');
        assert.deepEqual(known, [AREA_REQ], name);
        assert.deepEqual(errors, [], name);
        await ctx.close();
      }
    });

    await step('off: the card as before, no /api/known-channels request, the same DOM without the list', async () => {
      for (const c of [DESKTOP, PHONES[0]]) {
        const on = await open(browser, srv.base, c, '#/home?findKommune=0265');
        await page0(on.page);
        await on.page.waitForSelector(LIST, { state: 'attached', timeout: 15000 });
        const want = await cardHTML(on.page, true);
        await on.ctx.close();
        const off = await open(browser, srv.base, c, '#/home?findKommune=0265', { off: true });
        await page0(off.page);
        await off.page.waitForTimeout(1000);
        assert.equal(await off.page.locator(LIST).count(), 0, 'no channel list');
        assert.deepEqual(off.known, []);
        assert.equal(await cardHTML(off.page, false), want);
        // Review N4: pinned to the card as master (#1326 M4) draws it, so a
        // change made in both modes still fails here.
        assert.deepEqual(await cardShape(off.page), OFF_SHAPE);
        assert.deepEqual(off.errors, []);
        await off.ctx.close();
      }
      async function page0(p) { await waitCard(p, 'Roskilde (kommune)'); }
    });

    await step('DAGI off: no area block, no /api/known-channels request', async () => {
      const { ctx, page, known, errors } = await open(browser, srv.base, PHONES[0], '#/home?findKommune=0265', { dagiOff: true });
      await page.waitForSelector('#chooseNew, .home-chooser', { timeout: 15000 });
      await page.waitForTimeout(1500);
      assert.equal(await page.locator('#homeArea').count(), 0, 'no area block');
      assert.deepEqual(known, []);
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('axe (#1668 rules) on the list: light and dark, desktop and phone', async () => {
      for (const c of [DESKTOP, PHONES[0]]) for (const dark of [false, true]) {
        const { ctx, page } = await open(browser, srv.base, c, '#/home?findKommune=0265', { dark });
        await page.waitForSelector(rowSel('#dk-sjaelland'), { state: 'attached', timeout: 15000 });
        if (dark) await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
        await page.click(natSel('#dk') + ' summary');
        await axeCheck(page, '/home');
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
