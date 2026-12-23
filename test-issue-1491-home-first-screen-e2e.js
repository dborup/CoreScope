#!/usr/bin/env node
/**
 * E2E (#1491): Home's first screen on a cold start holds still, its route
 * focus is steady, and no first-visit hint covers a control. On a real Go
 * server (tests/e2e-1055-live.js harness).
 *
 * /api/config/client is answered by the server, delayed in the browser by
 * 400 ms or 1,000 ms, or never answered. A recorder (an init script) reads
 * the boxes of the field, Find and both chooser buttons in every animation
 * frame from the first one.
 *
 * Asserts:
 *   1. At 375x560, 360x640, 320x568 (touch) and 1280x800, config 400 ms and
 *      1,000 ms late: from the frame a control first shows, its box never
 *      changes (to 2.5 s after the config). 400 ms: the block is above the
 *      chooser (one frame). 1,000 ms: the chooser comes after about 500 ms
 *      without it, and the block comes below the chooser. Either way the
 *      block is in the chooser's 520 px column on the desktop.
 *   2. The config never answers: the chooser still comes (about 500 ms) and
 *      both buttons work; no block. A theme-refresh during the wait does not
 *      start it again.
 *   3. The route focus lands on the chooser's h1 on a normal load, with the
 *      config 400 ms and 1,000 ms late, never answered, with DAGI off, and
 *      after a click on the Home link from another page.
 *   4. Phones, a normal load with DAGI on: no first-visit hint's pill covers
 *      any control of the first screen.
 *   5. The two CSS rules of #1326 M1: at 375x560 and 320x568 the chooser
 *      buttons sit on one row with an 8 px gap; at 1280x800 the block above
 *      the chooser is 520 px wide and centred.
 *   6. Leaving Home during the wait (#/nodes): the chooser and the block are
 *      not drawn on the next page.
 *   7. DAGI off: no wait (the chooser is drawn as on master: no block, the
 *      master layout), the h1 focused.
 *   8. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1491-home-first-screen-e2e.js
 * Optional: E2E_PORT_BASE (default 13900); SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1039-home-area-nodes.sql';
// The default site name. A name that wraps the chooser's h1 onto another
// line still moves the buttons when the boot theme-refresh writes it (on
// master too, with DAGI on or off, on every load): the name comes from
// /api/config/theme, and SITE_CONFIG waits for /api/config/client as well
// (#969). That is a separate cause, left for an owner decision (see the PR).
const CONFIG = {};
const TITLE = 'h1 in chooser:Welcome to CoreScope';
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }, { width: 320, height: 568 }];
const DESKTOP = { width: 1280, height: 800 };
const isPhone = (vp) => vp.width < 600;
const vpName = (vp) => vp.width + 'x' + vp.height;
const CONTROLS = ['#homeAreaInput', '.home-area-find', '#chooseNew', '#chooseExp'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const delay = (ms) => new Promise(r => setTimeout(r, ms));

// Records, per control, each distinct box from the first frame it shows,
// with its time (performance.now()). Runs before any page script.
function recorder(sels) {
  const log = {};
  window.__boxLog = log;
  const key = (r) => [r.left, r.top, r.width, r.height].map(v => Math.round(v * 2) / 2).join(',');
  function frame(ts) {
    for (const s of sels) {
      const e = document.querySelector(s);
      if (!e) continue;
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const k = key(r);
      const l = log[s] || (log[s] = []);
      if (!l.length || l[l.length - 1].k !== k) l.push({ k, t: Math.round(ts) });
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/** A cold context. config: { delayMs } | { never: true } | null. */
async function context(browser, base, vp, config) {
  const ctx = await browser.newContext({ viewport: vp, hasTouch: isPhone(vp), isMobile: isPhone(vp), baseURL: base });
  await ctx.addInitScript(recorder, CONTROLS);
  const held = [];
  if (config) {
    await ctx.route(u => new URL(u).pathname === '/api/config/client', async (r) => {
      if (config.never) { held.push(r); return; }
      await delay(config.delayMs);
      await r.continue().catch(() => {});
    });
  }
  ctx.releaseHeld = () => Promise.all(held.map(r => r.abort().catch(() => {})));
  return ctx;
}

const boxLog = (page) => page.evaluate(() => window.__boxLog);
const focused = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a ? a.tagName.toLowerCase() + (a.closest('.home-chooser') ? ' in chooser' : '') + ':' + a.textContent.trim().slice(0, 40) : '';
});
const where = (page) => page.evaluate(() => {
  const area = document.getElementById('homeArea');
  if (!area) return 'none';
  return area.parentElement.id === 'homeAreaSlot' ? 'above' : area.parentElement.id === 'homeAreaSlotLate' ? 'below' : area.parentElement.id;
});

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1491-'));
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
    console.log('\n#1491 — Home: the first screen holds still (' + BASE + ')\n');

    for (const vp of [...PHONES, DESKTOP]) {
      for (const ms of [400, 1000]) {
        await step(vpName(vp) + ', config ' + ms + ' ms late: no control moves once it shows; the block is ' + (ms < 500 ? 'above' : 'below') + ' the chooser; the h1 has the focus', async () => {
          const ctx = await context(browser, BASE, vp, { delayMs: ms });
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/home');
          await page.waitForSelector('#chooseNew');
          await page.waitForSelector('#homeArea', { state: 'attached', timeout: 15000 });
          // Past the boot theme-refresh (300 ms after the config) and more.
          await delay(2500);
          const log = await boxLog(page);
          const moved = Object.keys(log).filter(s => log[s].length > 1).map(s => s + ' ' + JSON.stringify(log[s]));
          assert(!moved.length, 'a control moved after it showed: ' + moved.join(' | '));
          for (const s of ['#chooseNew', '#chooseExp']) assert(log[s], s + ' never showed');
          assert.equal(await where(page), ms < 500 ? 'above' : 'below');
          // Above or below, the block is in the chooser's 520 px column.
          const w = await page.evaluate(() => Math.round(document.getElementById('homeArea').getBoundingClientRect().width));
          assert(isPhone(vp) ? w === vp.width : w === 520, 'the block is ' + w + ' px wide');
          const t0 = log['#chooseNew'][0].t;
          if (ms < 500) {
            // One frame: the field shows with the buttons.
            assert(log['#homeAreaInput'] && log['#homeAreaInput'][0].t === t0, 'the block and the chooser in one frame ' + JSON.stringify(log));
          }
          assert.equal(await focused(page), TITLE);
          await shot(page, 'late-' + ms + '-' + vpName(vp));
          await ctx.close();
        });
      }
    }

    for (const vp of [PHONES[0], DESKTOP]) {
      await step(vpName(vp) + ', config never answers: the chooser still comes, without the block, and works', async () => {
        const ctx = await context(browser, BASE, vp, { never: true });
        const page = await ctx.newPage();
        track(page);
        const t = Date.now();
        await page.goto('/#/home');
        await page.waitForSelector('#chooseNew', { timeout: 5000 });
        const log = await boxLog(page);
        assert(log['#chooseNew'][0].t < 3000, 'the chooser came at ' + log['#chooseNew'][0].t + ' ms');
        await delay(1000);
        assert.equal(await where(page), 'none');
        assert.match(await focused(page), /^h1 in chooser:Welcome to /);
        assert.equal((await boxLog(page))['#chooseNew'].length, 1, 'the buttons stayed put');
        await page.click('#chooseExp');
        await page.waitForSelector('.home-hero', { timeout: 5000 });
        assert(Date.now() - t < 15000);
        await ctx.releaseHeld();
        await ctx.close();
      });
    }

    await step('a theme-refresh during the wait does not start the wait again', async () => {
      const ctx = await context(browser, BASE, PHONES[0], { never: true });
      // Counts the waits: a time limit here failed on a slow CI runner.
      await ctx.addInitScript(() => {
        let real;
        window.__waits = [];
        Object.defineProperty(window, 'meshConfigReadyWithin', { configurable: true,
          set: (f) => { real = f; },
          get: () => real && ((ms) => { window.__waits.push(performance.now()); return real(ms); }) });
      });
      const page = await ctx.newPage();
      track(page);
      await page.goto('/#/home', { waitUntil: 'domcontentloaded' });
      // Inside the wait (the chooser comes about 500 ms after it starts).
      const sent = await page.evaluate(() => new Promise((resolve) => {
        const go = () => {
          if (document.getElementById('chooseNew')) return resolve(false);
          if (!window.__waits.length) return setTimeout(go, 5);
          window.dispatchEvent(new CustomEvent('theme-refresh'));
          resolve(true);
        };
        go();
      }));
      assert(sent, 'the chooser came before the refresh could be sent');
      await page.waitForSelector('#chooseNew', { timeout: 5000 });
      assert.equal(await page.evaluate(() => window.__waits.length), 1, 'waits started');
      await ctx.releaseHeld();
      await ctx.close();
    });

    for (const vp of [...PHONES, DESKTOP]) {
      await step(vpName(vp) + ', a normal load: the block and the chooser in one frame, the h1 focused, nothing moves', async () => {
        const ctx = await context(browser, BASE, vp, null);
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/home');
        await page.waitForSelector('#homeArea', { timeout: 15000 });
        await delay(1500);
        const log = await boxLog(page);
        assert.equal(log['#homeAreaInput'][0].t, log['#chooseNew'][0].t, 'one frame');
        const moved = Object.keys(log).filter(s => log[s].length > 1).map(s => s + ' ' + JSON.stringify(log[s]));
        assert(!moved.length, 'a control moved: ' + moved.join(' | '));
        assert.equal(await where(page), 'above');
        assert.equal(await focused(page), TITLE);
        if (isPhone(vp)) {
          // #1326 M1's row: both buttons on one row, 8 px apart (F5).
          const r = await page.evaluate(() => {
            const a = document.getElementById('chooseNew').getBoundingClientRect();
            const b = document.getElementById('chooseExp').getBoundingClientRect();
            return { sameRow: a.top === b.top, gap: Math.round(b.left - a.right) };
          });
          assert.deepEqual(r, { sameRow: true, gap: 8 }, 'the buttons on one row');
        } else {
          // #1326 M1's column: the block is 520 px, centred (F5).
          const r = await page.evaluate(() => {
            const a = document.getElementById('homeArea').getBoundingClientRect();
            return { w: Math.round(a.width), centred: Math.abs((a.left + a.right) / 2 - document.documentElement.clientWidth / 2) <= 1 };
          });
          assert.deepEqual(r, { w: 520, centred: true }, 'the block in the 520 px column');
        }
        await ctx.close();
      });
    }

    for (const vp of PHONES) {
      await step(vpName(vp) + ', first visit (touch): no hint covers a control of the first screen', async () => {
        const ctx = await context(browser, BASE, vp, null);
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/home');
        await page.waitForSelector('#homeArea', { timeout: 15000 });
        // The hints show 800 ms after the page settles; the slide-in is 240 ms.
        await delay(2000);
        const r = await page.evaluate(() => {
          const sel = 'a[href], button, input, select, textarea, summary, [role="button"], [role="tab"], [role="link"]';
          const ctrls = [...document.querySelectorAll(sel)].filter(e => !e.closest('.gesture-hint'))
            .map(e => ({ e, r: e.getBoundingClientRect() }))
            .filter(c => c.r.width && c.r.height && c.r.bottom > 0 && c.r.top < innerHeight);
          const pills = [...document.querySelectorAll('.gesture-hint')]
            .filter(h => getComputedStyle(h).visibility !== 'hidden' && !h.classList.contains('gesture-hint-fading'));
          const hits = [];
          for (const h of pills) {
            const p = h.querySelector('.gesture-hint-inner').getBoundingClientRect();
            for (const c of ctrls) {
              if (p.left < c.r.right && p.right > c.r.left && p.top < c.r.bottom && p.bottom > c.r.top) {
                hits.push(h.getAttribute('data-gesture-hint') + ' over ' + (c.e.id || c.e.className || c.e.tagName));
              }
            }
          }
          return { pills: pills.map(h => h.getAttribute('data-gesture-hint')), hits };
        });
        assert(!r.hits.length, 'hints over controls: ' + r.hits.join(', ') + ' (pills shown: ' + r.pills.join(', ') + ')');
        await shot(page, 'hints-' + vpName(vp));
        await ctx.close();
      });
    }

    await step('1280x800, into Home from another page (a click on the Home link): the h1 has the focus', async () => {
      const ctx = await context(browser, BASE, DESKTOP, null);
      const page = await ctx.newPage();
      track(page);
      await page.goto('/#/nodes');
      await page.waitForFunction(() => window.MC_DAGI === true);
      await page.click('.nav-links [data-route="home"]');
      await page.waitForSelector('#homeAreaSlot #homeArea', { timeout: 15000 });
      await delay(300);
      assert.equal(await focused(page), TITLE);
      await ctx.close();
    });

    for (const cfg of [{ delayMs: 1000 }, { never: true }]) {
      await step('leaving Home during the wait (config ' + (cfg.never ? 'never answers' : '1,000 ms late') + '): nothing of the chooser on the next page', async () => {
        const ctx = await context(browser, BASE, PHONES[0], cfg);
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/home');
        await page.waitForFunction(() => window.location.hash === '#/home');
        await delay(100);
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await delay(2000);
        const r = await page.evaluate(() => ({
          chooser: !!document.querySelector('.home-chooser'),
          area: !!document.getElementById('homeArea'),
          hash: location.hash,
        }));
        assert.deepEqual(r, { chooser: false, area: false, hash: '#/nodes' });
        await ctx.releaseHeld();
        await ctx.close();
      });
    }

    await stop(on.child);
    const off = await startServer(serverBin, path.join(scratch, 'off'), {}, SEED, Object.assign({}, CONFIG, { dagi: { enabled: false } }));
    servers.push(off);
    for (const vp of [PHONES[0], DESKTOP]) {
      await step(vpName(vp) + ', DAGI off: the master chooser, no block, the h1 focused', async () => {
        const ctx = await context(browser, off.base, vp, null);
        const page = await ctx.newPage();
        track(page);
        await page.goto('/#/home');
        await page.waitForSelector('#chooseNew');
        await page.waitForFunction(() => window.MC_DAGI === false);
        await delay(800);
        assert.equal(await where(page), 'none');
        assert.equal(await page.evaluate(() => !!document.getElementById('homeAreaSlotLate')), false, 'no late slot');
        const s = await page.evaluate(() => {
          const a = document.getElementById('chooseNew').getBoundingClientRect();
          const b = document.getElementById('chooseExp').getBoundingClientRect();
          return { stacked: b.top >= a.bottom, minWidth: getComputedStyle(document.getElementById('chooseNew')).minWidth };
        });
        assert.deepEqual(s, { stacked: true, minWidth: '200px' }, 'the master layout');
        assert.equal(await focused(page), TITLE);
        await ctx.close();
      });
    }

    await step('no console errors', async () => {
      assert.deepEqual(errors.filter(e => !/favicon|ERR_ABORTED|ERR_FAILED|Failed to load resource/.test(e)), []);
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
