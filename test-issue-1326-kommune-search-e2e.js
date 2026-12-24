#!/usr/bin/env node
/**
 * E2E (#1326 M2): Home's "Find your area" takes a kommune or town name, on
 * a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN, tests/e2e-1055-live.js
 * harness) on a migrated copy of test-fixtures/e2e-fixture.db seeded with
 * test-fixtures/seed-1039-home-area-nodes.sql. /api/config/dagi is the real
 * embedded asset (99 kommuner, 605 postnummer entries). Nothing leaves the
 * machine.
 *
 * Asserts:
 *   1. The newcomer flow from a cold start, real taps, at 375x560 and
 *      360x640 in Chromium and WebKit: typing "Roskilde" sends nothing and
 *      previews "Roskilde (kommune)"; Find makes exactly one request
 *      (?kommune=0265), shows the card, writes #/home?findKommune=0265 (not
 *      ?kommune=) and offers "4000 Roskilde" as a link; a tap on it is one
 *      ?postnr=4000 request and #/home?postnr=4000. The site-wide DAGI
 *      choice saved before (postnr 7620) is unchanged. 44 px targets, no
 *      sideways scroll.
 *   2. Same engines and sizes: "Lyngby" and the keyboard's search key give
 *      a pick list of two (kommune first) with no request, the field keeps
 *      focus and both rows end in the upper half (above a phone keyboard);
 *      a tap on the kommune is one ?kommune=0173 request.
 *   3. Back from the Map chip shows the kommune card again; a reload of
 *      #/home?findKommune=0265 shows it again; a shared cold link shows it
 *      above the chooser with one request; an unknown findKommune says so
 *      with no request and leaves the address.
 *   4. Share on a kommune card copies /p?kommune=0265.
 *   5. "Xyz" says "No kommune or postnummer named “Xyz”" with no request.
 *   6. Desktop 1280x800: "Kobenhavn" + Enter opens København with its
 *      postnumre; the onward Map chip is #/map?kommune=0101.
 *   7. The per-keystroke work in the browser (HomeArea.preview over the
 *      real config, 200 runs) has a median and p95 under 2 ms.
 *   8. axe (wcag2a, wcag2aa) in light and dark at 375x560 and 1280x800 with
 *      the pick list and with the kommune card; no console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1326-kommune-search-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_ENGINES ("chromium,webkit") picks the phone engines (a WebKit that is
 * not installed, as on CI, is skipped with a note); SCREENSHOT_DIR
 * writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const playwright = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1039-home-area-nodes.sql';
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }];
const PHONE = PHONES[0];
const DESKTOP = { width: 1280, height: 800 };
// WebKit runs where it is installed (CI installs Chromium only): a missing
// WebKit is skipped with a note, as in test-issue-1567-packets-emoji-row-height-e2e.js.
let ENGINES = (process.env.E2E_ENGINES || 'chromium,webkit').split(',').filter(Boolean);
const isPhone = (vp) => vp.width < 600;
const vpName = (vp) => vp.width + 'x' + vp.height;
const SAVED = JSON.stringify({ param: 'postnr', code: '7620' });
// share.areas on, so Share copies the /p preview link (as in the #1039 suite).
const CONFIG = { share: { areas: { enabled: true } } };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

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
const settle = (page, ms) => page.waitForTimeout(ms);
const hint = (page) => page.evaluate(() => document.getElementById('homeAreaHint').textContent);

async function context(browser, base, viewport, opts) {
  const o = opts || {};
  const phone = isPhone(viewport);
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone && o.engine !== 'firefox', baseURL: base });
  await ctx.addInitScript(([level, theme, saved]) => {
    try {
      if (level) localStorage.setItem('meshcore-user-level', level);
      if (theme) localStorage.setItem('meshcore-theme', theme);
      if (saved && !sessionStorage.getItem('__seeded1326')) {
        localStorage.setItem('meshcore-dagi-filter', saved);
        sessionStorage.setItem('__seeded1326', '1');
      }
    } catch (_) { /* storage blocked */ }
    // A copy, not the OS share sheet, so the copied link can be read.
    try { Object.defineProperty(Navigator.prototype, 'share', { value: undefined, configurable: true }); } catch (_) { /* */ }
  }, [o.level || '', o.theme || '', o.saved || '']);
  return ctx;
}

async function waitCard(page, title) {
  await page.waitForFunction((t) => {
    const e = document.querySelector('#homeAreaCard:not([hidden]) .home-area-title');
    return e && e.textContent === t;
  }, title, { timeout: 15000 });
}

async function animationsDone(page) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(a => a.effect && a.effect.getComputedTiming().iterations !== Infinity)
    .map(a => a.finished.catch(() => {}))));
}

async function tap(page, sel, phone) {
  if (phone) await tapWhenSettled(page, sel);
  else await page.click(sel);
}

/** A cold #/home, the field tapped and `text` typed key by key. */
async function typeName(page, text, phone) {
  await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
  await tap(page, '#homeAreaInput', phone);
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'homeAreaInput');
  await page.fill('#homeAreaInput', '');
  await page.keyboard.type(text, { delay: 20 });
}

async function noOverflow(page, width) {
  const sw = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
  assert(sw <= width, 'page is ' + sw + ' px wide at ' + width);
}

async function bigEnough(page, sel) {
  const small = await page.evaluate((s) => [...document.querySelectorAll(s)]
    .filter(e => e.offsetParent !== null)
    .map(e => { const r = e.getBoundingClientRect(); return { t: e.textContent.trim(), w: r.width, h: r.height }; })
    .filter(r => r.w < 44 || r.h < 44), sel);
  assert.deepEqual(small, [], 'targets under 44 px');
}

async function stubCopy(page) {
  await page.evaluate(() => {
    window.__copied = [];
    window.copyToClipboard = (t, ok) => { window.__copied.push(t); if (ok) ok(); };
  });
}

async function axeClean(page, label) {
  await animationsDone(page);
  const r = await new AxeBuilder({ page }).include('#homeArea').withTags(['wcag2a', 'wcag2aa']).analyze();
  const v = r.violations.map(x => x.id + ' (' + x.nodes.length + '): ' + x.nodes.map(n => n.target.join(' ')).slice(0, 3).join(', '));
  assert.deepEqual(v, [], label + ' axe violations');
  assert(r.passes.length > 0, label + ': axe saw nothing (false-clean)');
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1326m2-'));
  const browsers = {};
  const launch = async (engine) => {
    if (!browsers[engine]) {
      browsers[engine] = await playwright[engine].launch(engine === 'chromium' ? {
        executablePath: process.env.CHROMIUM_PATH || undefined,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
      } : {});
    }
    return browsers[engine];
  };
  const errors = [];
  const track = (page, engine) => page.on('console', m => { if (m.type() === 'error') errors.push(engine + ': ' + m.text()); });
  let server = null;
  try {
    for (const engine of ENGINES.filter(e => e !== 'chromium')) {
      try { await launch(engine); }
      catch (e) {
        console.log('  - ' + engine + ': not installed here, skipped');
        ENGINES = ENGINES.filter(x => x !== engine);
      }
    }
    server = await startServer(serverBin, path.join(scratch, 'on'), {}, SEED, CONFIG);
    const BASE = server.base;
    console.log('\n#1326 M2 — Home: Find your area by kommune or town name (' + BASE + ')\n');

    for (const engine of ENGINES) {
      for (const vp of PHONES) {
        const label = engine + ' ' + vpName(vp);
        await step(label + ', cold, real taps: "Roskilde" is one kommune request, findKommune in the address, 4000 as a link', async () => {
          const browser = await launch(engine);
          const ctx = await context(browser, BASE, vp, { engine, saved: SAVED });
          const page = await ctx.newPage();
          track(page, engine);
          const t = watch(page);
          await page.goto('/#/home');
          await page.waitForSelector('#chooseNew');
          await typeName(page, 'Roskilde', true);
          await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent === 'Roskilde (kommune)');
          assert.deepEqual(t.area, [], 'typing sends nothing');
          assert.equal(t.config, 1, 'the config, once');
          assert.equal(await page.getAttribute('#homeAreaInput', 'inputmode'), 'text');
          assert.equal(await page.getAttribute('#homeAreaInput', 'maxlength'), '40');
          await tap(page, '.home-area-find', true);
          await waitCard(page, 'Roskilde (kommune)');
          assert.deepEqual(t.area, ['?kommune=0265']);
          const h = await hashParams(page);
          assert.equal(h.findKommune, '0265');
          assert.equal(h.kommune, undefined, 'the site-wide DAGI param is not written');
          assert.equal(await hint(page), 'Showing Roskilde (kommune)');
          assert.equal(await page.inputValue('#homeAreaInput'), 'Roskilde');
          assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), SAVED, 'the site-wide choice is unchanged');
          assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-user-level')), null, 'the chooser is still unanswered');
          assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.home-area-related-link')].map(a => [a.textContent, a.getAttribute('href')])),
            [['4000 Roskilde', '#/home?postnr=4000']]);
          assert.equal(await page.textContent('.home-area-related-title'), 'Postnumre named Roskilde:');
          assert.equal(await page.getAttribute('.home-area-chip[data-link="map"]', 'href'), '#/map?kommune=0265');
          await noOverflow(page, vp.width);
          // The controls (the DAGI credit's Licence and Terms are text links).
          await bigEnough(page, '#homeAreaInput, .home-area-find, .home-area-chip, .home-area-choice');
          await shot(page, 'kommune-card-' + engine + '-' + vpName(vp));
          await tap(page, '.home-area-related-link', true);
          await waitCard(page, '4000 Roskilde');
          assert.deepEqual(t.area, ['?kommune=0265', '?postnr=4000']);
          const h2 = await hashParams(page);
          assert.deepEqual([h2.postnr, h2.findKommune], ['4000', undefined]);
          assert.equal(await page.inputValue('#homeAreaInput'), '4000');
          assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), SAVED);
          await ctx.close();
        });

        await step(label + ', real taps: "Lyngby" + the keyboard\'s search key is a pick list of two above the keyboard, no request; a pick is one request', async () => {
          const browser = await launch(engine);
          const ctx = await context(browser, BASE, vp, { engine });
          const page = await ctx.newPage();
          track(page, engine);
          const t = watch(page);
          await page.goto('/#/home');
          await typeName(page, 'Lyngby', true);
          await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent === '2 matches');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#homeAreaChoices:not([hidden]) .home-area-choice');
          await settle(page, 200);
          assert.equal(await hint(page), '2 matches for “Lyngby”: pick one');
          const rows = await page.evaluate(() => [...document.querySelectorAll('#homeAreaChoices .home-area-choice')].map(b => {
            const r = b.getBoundingClientRect();
            return { name: b.querySelector('.home-area-choice-name').textContent, kind: b.querySelector('.home-area-choice-kind').textContent, top: r.top, bottom: r.bottom, h: r.height };
          }));
          assert.deepEqual(rows.map(r => [r.name, r.kind]), [['Lyngby-Taarbæk', 'kommune'], ['2800 Kongens Lyngby', 'postnummer']]);
          assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'homeAreaInput', 'the field keeps focus (the keyboard stays up)');
          const top = await page.evaluate(() => (document.querySelector('.top-nav') || document.querySelector('nav')).getBoundingClientRect().bottom);
          for (const r of rows) {
            assert(r.h >= 44, r.name + ' is ' + r.h + ' px high');
            assert(r.top >= top - 0.5 && r.bottom <= vp.height / 2, r.name + ' is not between the top bar and a keyboard over the lower half: ' + JSON.stringify(r));
          }
          assert.deepEqual(t.area, [], 'a pick list sends nothing');
          await noOverflow(page, vp.width);
          await shot(page, 'pick-list-' + engine + '-' + vpName(vp));
          if (engine === 'chromium' && vp === PHONE) {
            // Editing the text drops the list; the search key brings it back.
            await page.keyboard.press('Backspace');
            await page.waitForFunction(() => document.getElementById('homeAreaChoices').hidden);
            await page.keyboard.type('y');
            await page.keyboard.press('Enter');
            await page.waitForSelector('#homeAreaChoices:not([hidden]) .home-area-choice');
          }
          await tap(page, '.home-area-choice[data-code="0173"]', true);
          await waitCard(page, 'Lyngby-Taarbæk (kommune)');
          assert.deepEqual(t.area, ['?kommune=0173']);
          assert.equal((await hashParams(page)).findKommune, '0173');
          assert.equal(await page.evaluate(() => document.getElementById('homeAreaChoices').hidden), true, 'the list closes');
          await ctx.close();
        });
      }
    }

    await step('chromium 375x560, real taps: Back from the Map chip and a reload show the kommune card again', async () => {
      const browser = await launch('chromium');
      const ctx = await context(browser, BASE, PHONE, {});
      const page = await ctx.newPage();
      track(page, 'chromium');
      const t = watch(page);
      await page.goto('/#/home');
      await typeName(page, 'Roskilde', true);
      await tap(page, '.home-area-find', true);
      await waitCard(page, 'Roskilde (kommune)');
      await tap(page, '.home-area-chip[data-link="map"]', true);
      await page.waitForFunction(() => location.hash.indexOf('#/map') === 0);
      assert.equal((await hashParams(page)).kommune, '0265', 'the onward link uses kommune=');
      await settle(page, 500);
      await page.goBack();
      await page.waitForFunction(() => location.hash.indexOf('#/home') === 0);
      await waitCard(page, 'Roskilde (kommune)');
      assert.equal((await hashParams(page)).findKommune, '0265');
      assert.equal(await page.inputValue('#homeAreaInput'), 'Roskilde');
      await page.reload();
      await waitCard(page, 'Roskilde (kommune)');
      assert.equal(await page.inputValue('#homeAreaInput'), 'Roskilde');
      assert(t.area.every(a => a === '?kommune=0265'), JSON.stringify(t.area));
      await ctx.close();
    });

    for (const engine of ENGINES) {
      await step(engine + ' 375x560: a shared cold #/home?findKommune=0265 shows the card above the chooser with one request', async () => {
        const browser = await launch(engine);
        const ctx = await context(browser, BASE, PHONE, { engine });
        const page = await ctx.newPage();
        track(page, engine);
        const t = watch(page);
        await page.goto('/#/home?findKommune=0265');
        await waitCard(page, 'Roskilde (kommune)');
        const pos = await page.evaluate(() => ({
          card: document.getElementById('homeAreaCard').getBoundingClientRect().bottom,
          chooser: document.querySelector('.home-chooser').getBoundingClientRect().top,
        }));
        assert(pos.card <= pos.chooser, JSON.stringify(pos));
        assert.deepEqual(t.area, ['?kommune=0265']);
        assert.equal(await page.inputValue('#homeAreaInput'), 'Roskilde');
        assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter')), null, 'the link sets no site-wide choice');
        await ctx.close();
      });
    }

    await step('an unknown #/home?findKommune=9999: the message, no request, the param gone', async () => {
      const browser = await launch('chromium');
      const ctx = await context(browser, BASE, DESKTOP, { level: 'experienced' });
      const page = await ctx.newPage();
      track(page, 'chromium');
      const t = watch(page);
      await page.goto('/#/home?findKommune=9999');
      await page.waitForFunction(() => (document.getElementById('homeAreaHint') || {}).textContent === 'There is no kommune 9999');
      assert.deepEqual(t.area, []);
      assert.equal((await hashParams(page)).findKommune, undefined);
      await ctx.close();
    });

    await step('375x560: a long unknown code in the address wraps in the message, the page does not scroll sideways', async () => {
      const browser = await launch('chromium');
      const ctx = await context(browser, BASE, PHONE, { level: 'experienced' });
      const page = await ctx.newPage();
      track(page, 'chromium');
      await page.goto('/#/home?findKommune=' + 'W'.repeat(200));
      await page.waitForFunction(() => /^There is no kommune W{40}$/.test((document.getElementById('homeAreaHint') || {}).textContent || ''));
      // Against the device width: on an emulated phone innerWidth grows with the content.
      const w = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(w <= PHONE.width, 'scrollWidth ' + w + ' at ' + PHONE.width);
      await ctx.close();
    });

    await step('Share on a kommune card copies /p?kommune=0265; "Xyz" says so and sends nothing', async () => {
      const browser = await launch('chromium');
      const ctx = await context(browser, BASE, PHONE, { level: 'new' });
      const page = await ctx.newPage();
      track(page, 'chromium');
      const t = watch(page);
      await page.goto('/#/home?findKommune=0265');
      await waitCard(page, 'Roskilde (kommune)');
      await stubCopy(page);
      await tap(page, '.home-area-share', true);
      await page.waitForFunction(() => window.__copied.length === 1);
      assert.deepEqual(await page.evaluate(() => window.__copied), [BASE + '/p?kommune=0265']);
      await typeName(page, 'Xyz', true);
      await tap(page, '.home-area-find', true);
      await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent === 'No kommune or postnummer named “Xyz”');
      assert.equal(await page.getAttribute('#homeAreaInput', 'aria-invalid'), 'true');
      assert.equal(await page.evaluate(() => document.getElementById('homeAreaCard').hidden), true);
      assert.deepEqual(t.area, ['?kommune=0265'], 'nothing for Xyz');
      assert.equal((await hashParams(page)).findKommune, undefined, 'the address drops the old lookup');
      await ctx.close();
    });

    await step('desktop 1280x800: "Kobenhavn" + Enter opens København with its postnumre; Map is #/map?kommune=0101', async () => {
      const browser = await launch('chromium');
      const ctx = await context(browser, BASE, DESKTOP, { level: 'experienced' });
      const page = await ctx.newPage();
      track(page, 'chromium');
      const t = watch(page);
      await page.goto('/#/home');
      await typeName(page, 'Kobenhavn', false);
      await page.keyboard.press('Enter');
      await waitCard(page, 'København (kommune)');
      assert.deepEqual(t.area, ['?kommune=0101']);
      const rel = await page.evaluate(() => [...document.querySelectorAll('.home-area-related-link')].map(a => a.textContent));
      assert(rel.includes('1050–1473 København K') && rel.includes('2100 København Ø'), rel.join(' | '));
      assert.equal(await page.getAttribute('.home-area-chip[data-link="map"]', 'href'), '#/map?kommune=0101');
      await shot(page, 'kommune-card-1280x800');
      await ctx.close();
    });

    await step('chromium 375x560: the per-keystroke work over the real config stays under 2 ms (median and p95 of 200)', async () => {
      const browser = await launch('chromium');
      const ctx = await context(browser, BASE, PHONE, {});
      const page = await ctx.newPage();
      track(page, 'chromium');
      await page.goto('/#/home');
      await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
      const m = await page.evaluate(async () => {
        await DagiFilter.enabled();
        const words = ['R', 'Ro', 'Ros', 'Roskilde', 'Kobenhavn', 'Københavns Kommune', 'Lyngby', 'Hoje Taastrup', 'Frede', 'Xyz'];
        for (let i = 0; i < 50; i++) words.forEach(w => HomeArea.preview(w, DagiFilter.entryFor, DagiFilter.findByName));
        const times = [];
        for (let i = 0; i < 200; i++) {
          const t0 = performance.now();
          HomeArea.preview(words[i % words.length], DagiFilter.entryFor, DagiFilter.findByName);
          times.push(performance.now() - t0);
        }
        times.sort((a, b) => a - b);
        return { median: times[100], p95: times[189], max: times[199] };
      });
      console.log('    in Chromium: median ' + m.median.toFixed(3) + ' ms, p95 ' + m.p95.toFixed(3) + ' ms, max ' + m.max.toFixed(3) + ' ms (timer resolution applies)');
      assert(m.median < 2 && m.p95 < 2, JSON.stringify(m));
      await ctx.close();
    });

    for (const theme of ['light', 'dark']) {
      for (const vp of [PHONE, DESKTOP]) {
        await step(vpName(vp) + ' ' + theme + ': axe finds nothing with the pick list, nor with the kommune card', async () => {
          const browser = await launch('chromium');
          const ctx = await context(browser, BASE, vp, { theme, level: isPhone(vp) ? '' : 'experienced' });
          const page = await ctx.newPage();
          track(page, 'chromium');
          await page.goto('/#/home');
          await typeName(page, 'Lyngby', isPhone(vp));
          await page.keyboard.press('Enter');
          await page.waitForSelector('#homeAreaChoices:not([hidden]) .home-area-choice');
          assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
          await axeClean(page, vpName(vp) + ' ' + theme + ' pick list');
          await shot(page, 'pick-list-' + vpName(vp) + '-' + theme);
          await tap(page, '.home-area-choice[data-code="0173"]', isPhone(vp));
          await waitCard(page, 'Lyngby-Taarbæk (kommune)');
          await axeClean(page, vpName(vp) + ' ' + theme + ' card');
          await ctx.close();
        });
      }
    }

    await step('no console errors', async () => {
      assert.deepEqual(errors.filter(e => !/favicon|ERR_ABORTED/.test(e)), []);
    });
  } finally {
    for (const b of Object.values(browsers)) await b.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
