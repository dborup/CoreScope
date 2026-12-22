#!/usr/bin/env node
/**
 * E2E (#1460): the timelapse GIF follows every setting chosen on the page,
 * on a real Go server with share.growth.enabled on and two article
 * milestones (growth.events).
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN, the
 * tests/e2e-area-share-server.js harness) on a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with
 * test-fixtures/seed-1460-timelapse-settings.sql: Danish nodes of every node
 * type first heard 200 days ago to today, two gone silent, one foreign in
 * Flensburg. The fixture's own nodes are in California: foreign, so the
 * time machine leaves them out with Foreign off, as the GIF does. Nothing
 * leaves the machine.
 *
 * Asserts, with real clicks (1280x800 mouse, light) and real taps (375x560
 * touch, dark):
 *   1. Growth: the range, the node types and the foreign toggle make the
 *      link (30 and 90 days by day), the tooltip names what you get, the
 *      download has the server's file name, and the GIF's frames (read
 *      from its per-frame comments) start on the range's first day. The
 *      numbers are compared with the page: the new nodes of the current
 *      month in the GIF equal the monthly chart's bar for the chosen types
 *      in a region scope (both count only positioned nodes there);
 *      the first and last frame equal the map time machine's counter for
 *      the same types on the same days.
 *   2. Time machine: Day, Week and the node types ticked on the map make
 *      the link, which follows a type ticked while the panel is open; the
 *      first and last frame equal its own counter. By day, with a history
 *      longer than 104 days, a visible line says the GIF is the last 104
 *      days (aria-describedby), at 1280, 375x560 and 360x640.
 *   3. Only Observers chosen: the button is off, the reason is visible,
 *      and it is reached by Shift+Tab (keyboard) and shown on a phone.
 *   4. One picture, one link: the same choice spelled another way is a
 *      cache hit. Every target 44 px on a phone; no sideways scroll at 375
 *      and 360 px; no console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1460-timelapse-settings-e2e.js
 * Optional: E2E_PORT_BASE (default 18460), E2E_FIXTURE_DB, SCREENSHOT_DIR,
 * GIF_OUT_DIR (writes gif-repeaters-90d.gif and gif-default.gif there).
 * Needs the sqlite3 CLI (the seed), as the #1055 suites.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer } = require('./tests/e2e-area-share-server');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { openFromNav } = require('./tests/e2e-nav');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const GIF_OUT = process.env.GIF_OUT_DIR || '';
const PORT_BASE = Number(process.env.E2E_PORT_BASE || 18460);
const GIF = '/api/analytics/growth/timelapse.gif';
const SEED = 'test-fixtures/seed-1460-timelapse-settings.sql';
const DAY = 86400000;
const TODAY = Math.floor(Date.now() / DAY);
const iso = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// The time machine's name of a day: "3 Sep 2026".
const tmDay = (d) => { const t = new Date(d * DAY); return t.getUTCDate() + ' ' + MONTHS[t.getUTCMonth()] + ' ' + t.getUTCFullYear(); };
const EVENTS = [
  { date: iso(TODAY - 15), label: 'MeshView in the local paper', url: 'https://example.org/paper' },
  { date: iso(TODAY - 2), label: 'Second article' },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// frames reads a GIF89a's per-frame comments (internal/timelapse
// frameComment): [{k, lo, hi, active, new}], lo and hi as day numbers.
function frames(buf) {
  assert.equal(buf.slice(0, 6).toString('latin1'), 'GIF89a', 'not a GIF89a');
  let i = 13 + (buf[10] & 0x80 ? 3 * (1 << ((buf[10] & 7) + 1)) : 0);
  const out = [];
  let images = 0;
  const blocks = () => { const parts = []; while (buf[i] !== 0) { parts.push(buf.slice(i + 1, i + 1 + buf[i])); i += buf[i] + 1; } i++; return Buffer.concat(parts); };
  for (;;) {
    const b = buf[i++];
    if (b === 0x3B) break;
    if (b === 0x21) {
      const label = buf[i++];
      const data = blocks();
      if (label !== 0xFE) continue;
      const m = /^frame=(\d+) lo=(\d{4}-\d\d-\d\d) hi=(\d{4}-\d\d-\d\d) active=(\d+) new=(\d+)$/.exec(data.toString('latin1'));
      assert(m, 'comment ' + data.toString('latin1'));
      out.push({ k: +m[1], lo: Date.parse(m[2]) / DAY, hi: Date.parse(m[3]) / DAY, active: +m[4], new: +m[5] });
    } else if (b === 0x2C) {
      images++;
      const packed = buf[i + 8];
      i += 9 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0) + 1;
      blocks();
    } else throw new Error('bad GIF block ' + b + ' at ' + (i - 1));
  }
  assert.equal(out.length, images, 'one comment per frame');
  out.forEach((f, k) => assert.equal(f.k, k));
  return out;
}

// rendering waits, at most 90 s, until a fresh browser draws animation
// frames, and returns how long that took. The wait is for a stall seen on
// one machine only: there a just-launched headless Chromium drew none for
// tens of seconds (a blank 1280x800 page got 0 frames a second for up to
// 60 s, then 31-61), and every click waited for a stable target that never
// came. Where the browser draws at once (CI), it returns in well under a
// second; it never fails the suite on its own.
async function rendering(browser) {
  const t0 = Date.now();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await ctx.newPage();
    await page.setContent('<p>frames</p>');
    const frames = () => Promise.race([
      page.evaluate(() => new Promise((done) => { let n = 0; const t = performance.now(); (function tick() { n++; if (performance.now() - t < 500) requestAnimationFrame(tick); else done(n); })(); })),
      new Promise((done) => setTimeout(() => done(0), 2000)),
    ]);
    while (Date.now() - t0 < 90000 && (await frames()) < 10) { /* not drawing yet */ }
  } finally { await ctx.close().catch(() => {}); }
  return Date.now() - t0;
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1460-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'on'), false, PORT_BASE, { growth: { enabled: true } }, SEED, { growth: { events: EVENTS } });
    const BASE = server.base;
    console.log('\n#1460 — the timelapse GIF follows the page (' + BASE + ')\n');
    console.log('  (the browser renders after ' + (await rendering(browser)) + ' ms)');

    async function cold(viewport, touch, theme) {
      const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, colorScheme: theme, acceptDownloads: true, deviceScaleFactor: 1 });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) => route.fulfill({ status: 204, body: '' }));
      await ctx.addInitScript(() => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      return { ctx, page };
    }
    const press = (page, touch, sel) => (touch ? tapWhenSettled(page, sel) : page.click(sel));
    const href = (page, sel) => page.getAttribute(sel, 'href');
    const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    async function box44(page, sel) {
      const b = await page.locator(sel).boundingBox();
      assert(b && b.width >= 44 && b.height >= 44, sel + ' target ' + JSON.stringify(b));
    }
    async function download(page, touch, sel) {
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), press(page, touch, sel)]);
      return { name: dl.suggestedFilename(), bytes: fs.readFileSync(await dl.path()) };
    }
    async function shot(page, name) {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, name + '.png') });
    }
    async function openGrowth(page, touch) {
      if (touch) {
        await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
        await tapWhenSettled(page, '[data-bottom-nav-more-route="analytics"]');
        await page.waitForSelector('.tab-btn[data-tab="growth"]');
        await tapWhenSettled(page, '.tab-btn[data-tab="growth"]', { minHeight: 24 });
      } else {
        await openFromNav(page, 'analytics');
        await page.waitForSelector('.tab-btn[data-tab="growth"]');
        await page.click('.tab-btn[data-tab="growth"]');
      }
      await page.waitForSelector(GT, { state: 'visible' });
    }
    async function openMap(page, touch) {
      if (touch) await tapWhenSettled(page, '.bottom-nav [data-route="map"]');
      else await page.click('.nav-link[data-route="map"]');
      await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible' });
    }
    async function openTimeMachine(page, touch) {
      await press(page, touch, '[data-testid="tm-toggle"]');
      await page.waitForSelector('[data-testid="tm-panel"]', { state: 'visible' });
      await page.waitForFunction(() => /\d/.test((document.querySelector('[data-testid="tm-counter"]') || {}).textContent || ''));
    }
    // tmCounts moves the time machine to day d (its slider: a range input,
    // set as a drag does) and reads its counter, "N active, M new this …".
    async function tmCounts(page, d, label) {
      await page.$eval('[data-testid="tm-slider"]', (el, day) => {
        el.value = String(Number(el.max) - day);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, TODAY - d);
      await page.waitForFunction((l) => (document.querySelector('[data-testid="tm-date"]').textContent || '').startsWith(l), label, { timeout: 10000 })
        .catch(async (e) => {
          const st = await page.$eval('[data-testid="tm-slider"]', (el) => ({ min: el.min, max: el.max, value: el.value, date: document.querySelector('[data-testid="tm-date"]').textContent }));
          throw new Error('the time machine is not on ' + label + ': ' + JSON.stringify(st) + ' (' + e.message.split('\n')[0] + ')');
        });
      const t = await page.textContent('[data-testid="tm-counter"]');
      const m = /^([\d,]+) active, ([\d,]+) new this /.exec(t);
      assert(m, 'counter ' + t);
      return { active: +m[1].replace(/,/g, ''), new: +m[2].replace(/,/g, '') };
    }
    // tmSpeed presses the time machine's Day, Week or Month and waits until
    // its counter reads in those steps: the button is pressed at once, the
    // slider and the counter follow in the time machine's next animation
    // frame (seek, syncReadout).
    async function tmSpeed(page, touch, speed) {
      const sel = '.tm-speed-btn[data-speed="' + speed + '"]';
      await press(page, touch, sel);
      await page.waitForSelector(sel + '[aria-pressed="true"]');
      await page.waitForFunction((s) => new RegExp(' new this ' + s + '$').test(document.querySelector('[data-testid="tm-counter"]').textContent || ''), speed);
    }
    // mapRoles sets the map's node-type boxes (#mcRoleChecks) by clicks.
    async function mapRoles(page, want) {
      for (const r of ['repeater', 'companion', 'room', 'sensor', 'observer']) {
        const box = page.locator('#mcRoleChecks input[data-role="' + r + '"]');
        if ((await box.isChecked()) !== want.includes(r)) await box.click();
      }
    }
    // lastDays checks the time machine's line about the GIF's 104 days
    // (PR #1466 review F3): shown by day before the download, describing
    // the link, inside the screen and not covered, no sideways scroll.
    async function lastDays(page) {
      assert(await page.isVisible(TN), 'the 104 days line is not shown');
      assert.equal((await page.textContent(TN)).trim(), 'GIF: the last 104 days');
      assert.equal(await page.getAttribute(TM, 'aria-describedby'), await page.getAttribute(TN, 'id'));
      assert(await sideways(page) <= 0, 'sideways scroll with the 104 days line');
      const hidden = await page.evaluate((sels) => sels.filter((sel) => {
        const e = document.querySelector(sel);
        const r = e && e.getBoundingClientRect();
        if (!r || !r.width || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return true;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !hit || !(e === hit || e.contains(hit));
      }), [TM, TN, '[data-testid="tm-date"]', '[data-testid="tm-slider"]', '.tm-speed-btn[data-speed="day"]', '.tm-play']);
      assert.deepEqual(hidden, [], 'outside the screen or covered');
    }
    // growthMonth is the monthly readout's count of the shown node types
    // in the newest month: "Dec 2026 (so far): 2 repeaters, 1 room first heard".
    async function growthMonth(page) {
      const t = await page.textContent('.growth-an-months-sec .growth-an-readout');
      const head = t.split(';')[0];
      assert(/\(so far\): /.test(head), 'readout ' + t);
      return [...head.matchAll(/(\d+) (?:repeater|companion|room|sensor)s?\b/g)].reduce((n, m) => n + Number(m[1]), 0);
    }
    const monthStart = (() => { const t = new Date(TODAY * DAY); return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) / DAY; })();

    const GT = '.growth-an-timelapse';
    const GN = '.growth-an-timelapse-note';
    const TM = '[data-testid="tm-gif"]';
    const TN = '[data-testid="tm-gif-note"]';
    const OBS = ' (observers are not in the GIF)';
    const OFF = 'Choose a node type: observers are not in the GIF.';
    let ninety = null;

    await step('1280x800 mouse: Growth, repeaters and rooms over 30 days by day; the GIF\'s first and last frame match the time machine', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false, 'light');
      try {
        await openGrowth(page, false);
        assert.equal(await href(page, GT), BASE + GIF + '?range=90d&step=day', 'the default range is 90 days by day');
        for (const r of ['companion', 'sensor']) await page.click('.growth-an-role-btn[data-role="' + r + '"]');
        await page.click('.growth-an-range-btn[data-range="30d"]');
        assert.equal(await href(page, GT), BASE + GIF + '?role=repeater,room&range=30d&step=day');
        assert.equal(await page.getAttribute(GT, 'title'), 'A GIF of the repeaters and rooms, day by day, the last 30 days' + OBS);
        await page.click('.growth-an-range-btn[data-range="1y"]');
        assert.equal(await href(page, GT), BASE + GIF + '?role=repeater,room&range=1y&step=week', '1 year is by week');
        await page.click('.growth-an-range-btn[data-range="all"]');
        assert.equal(await href(page, GT), BASE + GIF + '?role=repeater,room&step=week', 'All is by week');
        await page.click('.growth-an-foreign');
        assert.equal(await href(page, GT), BASE + GIF + '?role=repeater,room&step=week&foreign=1');
        await page.click('.growth-an-foreign');
        await page.click('.growth-an-range-btn[data-range="30d"]');
        await shot(page, '1460-growth-1280-light');
        const { name, bytes } = await download(page, false, GT);
        assert.equal(name, 'network-growth-repeater-room-30d-day.gif');
        const fr = frames(bytes);
        assert.equal(fr.length, 30);
        assert.deepEqual([fr[0].lo, fr[29].lo], [TODAY - 29, TODAY], 'the range\'s first day to today');
        // The same choice spelled another way is the same cached picture.
        const again = await fetch(BASE + GIF + '?step=day&range=30d&role=room,repeater,observer');
        assert.equal(again.headers.get('x-corescope-card'), 'hit');

        // The map with the same node types, the time machine by day.
        await openMap(page, false);
        await mapRoles(page, ['repeater', 'room', 'observer']);
        await openTimeMachine(page, false);
        await tmSpeed(page, false, 'day');
        const first = await tmCounts(page, fr[0].lo, tmDay(fr[0].lo));
        const last = await tmCounts(page, TODAY, tmDay(TODAY));
        assert.deepEqual([fr[0].active, fr[0].new], [first.active, first.new], 'first frame vs the time machine on ' + iso(fr[0].lo));
        assert.deepEqual([fr[29].active, fr[29].new], [last.active, last.new], 'last frame vs the time machine today');
        assert(last.new >= 1 && first.active >= 1, 'the fixture counts nothing: ' + JSON.stringify([first, last]));
      } finally { await ctx.close(); }
    });

    await step('1280x800 mouse: the time machine\'s GIF follows Day, Week and the ticked types, also while open; off with only observers, reached by keyboard', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false, 'light');
      try {
        await openMap(page, false);
        await mapRoles(page, ['repeater', 'room', 'observer']);
        await openTimeMachine(page, false);
        assert.equal(await href(page, TM), BASE + GIF + '?role=repeater,room&step=month');
        await tmSpeed(page, false, 'week');
        assert.equal(await href(page, TM), BASE + GIF + '?role=repeater,room&step=week');
        await tmSpeed(page, false, 'day');
        assert.equal(await href(page, TM), BASE + GIF + '?role=repeater,room&step=day');
        assert.equal(await page.getAttribute(TM, 'title'), 'A GIF of the repeaters and rooms, day by day, the last 104 days' + OBS);
        await lastDays(page);
        // A type ticked while the panel is open.
        await mapRoles(page, ['repeater', 'companion', 'room', 'observer']);
        assert.equal(await href(page, TM), BASE + GIF + '?role=repeater,companion,room&step=day');
        const { name, bytes } = await download(page, false, TM);
        assert.equal(name, 'network-growth-repeater-companion-room-day.gif');
        const fr = frames(bytes);
        assert.equal(fr.length, 104, 'by day: the newest 104 days');
        assert.deepEqual([fr[0].lo, fr[103].lo], [TODAY - 103, TODAY]);
        const first = await tmCounts(page, fr[0].lo, tmDay(fr[0].lo));
        const last = await tmCounts(page, TODAY, tmDay(TODAY));
        assert.deepEqual([fr[0].active, fr[0].new, fr[103].active, fr[103].new], [first.active, first.new, last.active, last.new],
          'first and last frame vs the time machine: ' + JSON.stringify([fr[0], fr[103], first, last]));
        // Week: the last frame is this ISO week, as the time machine's.
        await tmSpeed(page, false, 'week');
        const wk = frames(Buffer.from(await (await fetch(await href(page, TM))).arrayBuffer()));
        const wl = wk[wk.length - 1];
        const t = await page.textContent('[data-testid="tm-counter"]');
        assert.equal(t, wl.active + ' active, ' + wl.new + ' new this week', 'the week\'s counter vs the last weekly frame');
        // Only observers: off, the reason shown, reached by Shift+Tab.
        await mapRoles(page, ['observer']);
        assert.equal(await page.getAttribute(TM, 'href'), null);
        assert.equal(await page.getAttribute(TM, 'aria-disabled'), 'true');
        assert(await page.isVisible(TN), 'the reason is not shown');
        assert.equal((await page.textContent(TN)).trim(), OFF);
        await page.focus('.tm-close');
        await page.keyboard.press('Shift+Tab');
        assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid')), 'tm-gif', 'not reached by keyboard');
        await shot(page, '1460-timemachine-off-1280-light');
        await mapRoles(page, ['repeater', 'companion', 'room', 'sensor', 'observer']);
        assert.equal(await href(page, TM), BASE + GIF + '?step=week');
        assert.equal(await page.isVisible(TN), false);
      } finally { await ctx.close(); }
    });

    // The charts' scope Region Syddanmark (the seed's Odense and Esbjerg
    // repeaters): with a scope, the monthly chart counts only nodes the
    // growth series place in the region, so only positioned ones, as the
    // GIF does. The whole network's bar would also count nodes without a
    // position (the CI seeds add such repeaters), which no GIF can draw
    // (PR #1442), and so differ from the GIF on most days of a month
    // (PR #1466 review F1).
    await step('375x560 touch: Growth, repeaters in a region over 90 days by day; the current month\'s new nodes match the monthly chart; 44 px, no sideways scroll', async () => {
      const { ctx, page } = await cold({ width: 375, height: 560 }, true, 'dark');
      try {
        await openGrowth(page, true);
        await page.goto(BASE + '/#/analytics?tab=growth&scope=region:1083', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction((sel) => /scope=region%3A1083/.test((document.querySelector(sel) || {}).href || ''), GT);
        for (const r of ['companion', 'room', 'sensor', 'observer']) await tapWhenSettled(page, '.growth-an-role-btn[data-role="' + r + '"]');
        assert.equal(await href(page, GT), BASE + GIF + '?scope=region%3A1083&role=repeater&range=90d&step=day');
        assert.equal(await page.getAttribute(GT, 'title'), 'A GIF of the repeaters, day by day, the last 90 days, Region Syddanmark');
        await page.locator(GT).scrollIntoViewIfNeeded();
        await box44(page, GT);
        assert(await sideways(page) <= 0, 'sideways scroll');
        await shot(page, '1460-growth-375-dark');
        const { name, bytes } = await download(page, true, GT);
        assert.equal(name, 'network-growth-region-1083-repeater-90d-day.gif');
        ninety = bytes;
        const fr = frames(bytes);
        // The region's first repeater (Odense) is 60 days old: the GIF
        // starts on its day, inside the 90 days, and ends today.
        assert.equal(fr.length, 61);
        assert.deepEqual([fr[0].lo, fr[60].lo], [TODAY - 60, TODAY]);
        // The new repeaters of the current month: the GIF's day frames
        // from the 1st against the monthly chart's newest bar.
        const gifMonth = fr.filter((f) => f.lo >= monthStart).reduce((n, f) => n + f.new, 0);
        assert.equal(gifMonth, await growthMonth(page), 'the current month\'s new repeaters');
        // The seed's Esbjerg repeater is first heard today: never 0 = 0.
        assert(gifMonth >= 1, 'the region counts no new repeater this month');
        // Only observers: off, the reason visible on the phone, a 44 px
        // target still.
        await tapWhenSettled(page, '.growth-an-role-btn[data-role="observer"]');
        await tapWhenSettled(page, '.growth-an-role-btn[data-role="repeater"]');
        assert.equal(await page.getAttribute(GT, 'aria-disabled'), 'true');
        assert.equal(await page.getAttribute(GT, 'href'), null);
        await page.locator(GN).scrollIntoViewIfNeeded();
        assert(await page.isVisible(GN), 'the reason is not shown');
        assert.equal((await page.textContent(GN)).trim(), OFF);
        await box44(page, GT);
        assert(await sideways(page) <= 0, 'sideways scroll with the note');
        await shot(page, '1460-growth-off-375-dark');
      } finally { await ctx.close(); }
    });

    await step('375x560 touch: the time machine by day; first and last frame match its counter; 44 px, no sideways scroll', async () => {
      const { ctx, page } = await cold({ width: 375, height: 560 }, true, 'dark');
      try {
        await openMap(page, true);
        await openTimeMachine(page, true);
        await tmSpeed(page, true, 'day');
        assert.equal(await href(page, TM), BASE + GIF + '?step=day');
        await box44(page, TM);
        assert(await sideways(page) <= 0, 'sideways scroll');
        await lastDays(page);
        await shot(page, '1460-timemachine-day-375-dark');
        const { name, bytes } = await download(page, true, TM);
        assert.equal(name, 'network-growth-day.gif');
        const fr = frames(bytes);
        assert.equal(fr.length, 104);
        const first = await tmCounts(page, fr[0].lo, tmDay(fr[0].lo));
        const last = await tmCounts(page, TODAY, tmDay(TODAY));
        assert.deepEqual([fr[0].active, fr[0].new, fr[103].active, fr[103].new], [first.active, first.new, last.active, last.new]);
        await shot(page, '1460-timemachine-375-dark');
      } finally { await ctx.close(); }
    });

    await step('360x640 touch: by day, the time machine names the GIF\'s 104 days before the download; by week it does not', async () => {
      const { ctx, page } = await cold({ width: 360, height: 640 }, true, 'light');
      try {
        await openMap(page, true);
        await openTimeMachine(page, true);
        assert.equal(await page.isVisible(TN), false, 'by month: no line');
        await tmSpeed(page, true, 'day');
        await lastDays(page);
        await box44(page, TM);
        await shot(page, '1460-timemachine-day-360-light');
        await tmSpeed(page, true, 'week');
        assert.equal(await page.isVisible(TN), false, 'by week: no line');
        assert.equal(await page.getAttribute(TM, 'aria-describedby'), null);
      } finally { await ctx.close(); }
    });

    await step('360x740 touch: the Growth share row and the time machine panel fit without sideways scroll, the buttons on one line', async () => {
      const { ctx, page } = await cold({ width: 360, height: 740 }, true, 'light');
      try {
        await openGrowth(page, true);
        for (const r of ['repeater', 'companion', 'room', 'sensor']) await tapWhenSettled(page, '.growth-an-role-btn[data-role="' + r + '"]');
        await page.locator(GN).scrollIntoViewIfNeeded();
        assert(await sideways(page) <= 0, 'sideways scroll');
        const fit = await page.$$eval('.growth-an-share-row > *:not([hidden]), ' + GN, (els) => els.map((e) => {
          const r = e.getBoundingClientRect();
          return { cls: e.className, left: r.left, right: r.right, h: r.height, lines: e.tagName === 'A' || e.tagName === 'BUTTON' ? Math.round(r.height / parseFloat(getComputedStyle(e).lineHeight || '20')) : 0 };
        }));
        for (const f of fit) {
          assert(f.left >= 0 && f.right <= 360, 'outside the screen: ' + JSON.stringify(f));
          if (f.lines) assert(f.h <= 48, 'a button wraps: ' + JSON.stringify(f));
        }
        await shot(page, '1460-growth-off-360-light');
        await openMap(page, true);
        await openTimeMachine(page, true);
        assert(await sideways(page) <= 0, 'sideways scroll with the time machine');
        await box44(page, TM);
        await shot(page, '1460-timemachine-360-light');
      } finally { await ctx.close(); }
    });

    await step('the default GIF keeps its link and file name; GIF_OUT_DIR gets the two GIFs', async () => {
      const r = await fetch(BASE + GIF + '?step=week');
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-disposition'), 'inline; filename="network-growth-week.gif"');
      const body = Buffer.from(await r.arrayBuffer());
      const fr = frames(body);
      assert(fr.length >= 28 && fr.length <= 30, 'weeks from 200 days ago: ' + fr.length);
      assert(body.length <= 4 << 20 && ninety && ninety.length <= 4 << 20);
      if (GIF_OUT) {
        fs.mkdirSync(GIF_OUT, { recursive: true });
        fs.writeFileSync(path.join(GIF_OUT, 'gif-default.gif'), body);
        fs.writeFileSync(path.join(GIF_OUT, 'gif-repeaters-90d.gif'), ninety);
      }
    });

    await step('no console errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    if (server) await stop(server.child);
    await browser.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n#1460 timelapse settings E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
