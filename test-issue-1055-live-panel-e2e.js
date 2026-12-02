#!/usr/bin/env node
/**
 * E2E (#1055, owner bug report): with a Danish area (DAGI) and an Area
 * selected, the Live controls panel ("MESH LIVE") covered the right-hand
 * map buttons, and its long notice made it two lines taller.
 *
 * On its own Go server (tests/e2e-1055-live-server.js: the M2 seed, one
 * test area AARHUS), at 1920x870, 1280x800, 768x1024 and 375x560, light and
 * dark, with the controls open, for "Kommune: Aarhus" and for Aarhus plus
 * Area AARHUS:
 *   1. The panel's box meets no map button (every Leaflet control, the VCR
 *      bar's buttons, the feed's show button) and neither the VCR bar nor the
 *      map credit; each button is the element at its own centre. Again with
 *      the notice's explanation open.
 *   2. The notice is one line (no wrap, nothing cut off) that names the rule
 *      and, for DAGI, the count of nodes with no position; the explanation
 *      (the Packets wording, ScopeMemberFilter.advertsOnlyNotice plus
 *      DagiFilter.hiddenNotice) is its title and opens and closes under a
 *      "why?" button.
 *   3. A DAGI selection grows the controls body by at most one row (the
 *      taller of the notice line and the DAGI trigger, plus the row gap;
 *      where Area's label pushes the DAGI trigger onto a row of its own,
 *      that row plus one notice line),
 *      measured against the same page without it (no selection, or Area
 *      only for Area plus DAGI), and the open or
 *      closed controls are remembered across a reload.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1055-live-panel-e2e.js
 * Optional: E2E_PORT_BASE (default 13900), E2E_FIXTURE_DB, SCREENSHOT_DIR
 * (writes one screenshot per size, theme and selection), E2E_PANEL_SIZES
 * and E2E_PANEL_THEMES (a subset, comma-separated, e.g. 1280x800 and light).
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { startServer, stop } = require('./tests/e2e-1055-live-server');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AREA = { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 };
// E2E_PANEL_SIZES ("1280x800,375x560") and E2E_PANEL_THEMES ("light") run a
// subset, for a quick local check; CI runs them all.
const pick = (env, all) => process.env[env] ? all.filter(v => process.env[env].split(',').includes(String(v).replace(',', 'x'))) : all;
const SIZES = pick('E2E_PANEL_SIZES', [[1920, 870], [1280, 800], [768, 1024], [375, 560]]);
const THEMES = pick('E2E_PANEL_THEMES', ['light', 'dark']);
const WHY_DAGI = 'Danish-area filter: only adverts are shown, because other packets do not name their sender.';
const WHY_BOTH = 'Area and Danish-area filters: only adverts are shown, because other packets do not name their sender.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function liveReady(page) {
  await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler() &&
    window._liveMemberScopesReady && window._liveMemberScopesReady(), null, { timeout: 20000 });
  await page.waitForSelector('#liveControlsToggle', { state: 'attached', timeout: 20000 });
}

async function openControls(page) {
  const open = await page.evaluate(() => document.getElementById('liveControlsToggle').getAttribute('aria-expanded') === 'true');
  if (!open) await page.click('#liveControlsToggle');
  await page.waitForSelector('#liveAreaFilter .region-dropdown-trigger', { state: 'visible' });
}

// Waits for the notice with the hidden-node count, then two frames for the
// layout (the rail and cap trackers run in animation frames).
async function noticeSettled(page, count = true) {
  await page.waitForFunction((count) => {
    const n = document.getElementById('liveScopeNotice');
    return n && !n.hidden && (!count || /position/.test(n.textContent));
  }, count, { timeout: 10000 });
  await frames(page);
}

// The panel, the map buttons, the bottom bars, and whether each button is
// the element at its own centre.
function layout() {
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const shown = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0;
  const name = (el) => el.id ? '#' + el.id : el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : el.tagName;
  const buttons = [].slice.call(document.querySelectorAll(
    '#liveMap .leaflet-control-container .leaflet-control a, #liveMap .leaflet-control-container .leaflet-control button,' +
    ' #vcrBar button, #feedShowBtn'))
    .filter(el => !el.closest('.leaflet-control-attribution') && shown(el))
    .map(el => {
      const b = box(el);
      const hit = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
      return { name: name(el), box: b, hit: !!hit && el.contains(hit), at: hit ? name(hit) : null };
    });
  const bars = ['#vcrBar', '#liveMap .leaflet-control-attribution', '#liveLegend:not(.hidden)']
    .map(s => document.querySelector(s)).filter(el => el && shown(el)).map(el => ({ name: name(el), box: box(el) }));
  return { panel: box(document.getElementById('liveHeader')), buttons, bars };
}

function overlaps(a, b) {
  const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return x > 0.5 && y > 0.5;
}

const frames = (page) => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

async function assertClear(page, where) {
  await frames(page); // the rail and panel-bottom trackers run in a frame
  const l = await page.evaluate(layout);
  assert(l.buttons.length >= 8, where + ': only ' + l.buttons.length + ' map buttons found');
  for (const b of l.buttons) {
    assert(!overlaps(l.panel, b.box), where + ': the panel ' + JSON.stringify(l.panel) + ' covers ' + b.name + ' ' + JSON.stringify(b.box));
    assert(b.hit, where + ': ' + b.name + ' is not clickable; ' + b.at + ' is at its centre');
  }
  for (const b of l.bars) {
    assert(!overlaps(l.panel, b.box), where + ': the panel ' + JSON.stringify(l.panel) + ' covers ' + b.name + ' ' + JSON.stringify(b.box));
  }
}

// The notice's one line: its text rects share one top, and nothing is cut.
const noticeLine = (page) => page.evaluate(() => {
  const line = document.querySelector('#liveScopeNotice .live-scope-notice-line');
  if (!line) return null;
  const range = document.createRange();
  range.selectNodeContents(line);
  const tops = new Set([].slice.call(range.getClientRects()).filter(r => r.width > 0).map(r => Math.round(r.top + r.height / 2)));
  const cut = [].slice.call(line.querySelectorAll('*')).concat([line]).some(el => el.scrollWidth > el.clientWidth + 1);
  const part = (id) => document.getElementById(id).textContent;
  return { text: line.textContent, rule: part('liveScopeRule'), count: part('liveScopeCount'), title: line.title, rows: tops.size, cut, height: line.getBoundingClientRect().height };
});

const bodyHeight = (page) => page.evaluate(() => document.getElementById('liveControlsBody').scrollHeight);

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, 'live-panel-' + name + '.png') });
}

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1055-panel-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  const numbers = [];
  try {
    server = await startServer(path.join(scratch, 'srv'), { AARHUS: AREA });
    const BASE = server.base;
    console.log('\n#1055 — the Live panel and the map buttons (' + BASE + ')\n');

    for (const [width, height] of SIZES) {
      for (const theme of THEMES) {
        const size = width + 'x' + height + '-' + theme;
        const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme });
        await ctx.addInitScript(t => {
          if (sessionStorage.getItem('e2e-seeded')) return;
          sessionStorage.setItem('e2e-seeded', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('live-controls-expanded', 'true');
        }, theme);
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));

        // The baselines: the same page with no selection, and with Area only
        // (Area's own trigger grows with its label; that is not DAGI's row).
        const base = { dagi: 0, 'dagi+area': 0 };
        await step(size + ': no selection, the open panel clears every map button', async () => {
          await page.goto(BASE + '/#/live');
          await liveReady(page);
          await openControls(page);
          await frames(page);
          base.dagi = await bodyHeight(page);
          await assertClear(page, size + ' no selection');
        });
        await step(size + ': Area only, the open panel clears every map button', async () => {
          await page.evaluate(() => localStorage.setItem('meshcore-area-filter', 'AARHUS'));
          await page.reload();
          await liveReady(page);
          await openControls(page);
          await noticeSettled(page, false);
          base['dagi+area'] = await bodyHeight(page);
          await assertClear(page, size + ' Area only');
        });

        for (const sel of ['dagi', 'dagi+area']) {
          const where = size + ' ' + sel;
          await step(where + ': the panel clears every map button and bar; each button is clickable', async () => {
            await page.evaluate(a => { if (a) localStorage.setItem('meshcore-area-filter', 'AARHUS'); else localStorage.removeItem('meshcore-area-filter'); }, sel === 'dagi+area');
            await page.goto(BASE + '/#/live?kommune=0751');
            await page.reload();
            await liveReady(page);
            await openControls(page);
            await noticeSettled(page);
            await shot(page, width + 'x' + height + '-' + theme + '-' + sel.replace('+', '-'));
            await assertClear(page, where);
          });

          await step(where + ': the notice is one line with the rule and the count; the explanation is its title', async () => {
            const l = await noticeLine(page);
            assert(l, 'no notice line');
            assert.equal(l.rows, 1, 'the notice runs over ' + l.rows + ' lines: ' + l.text);
            assert(!l.cut, 'the notice is cut off: ' + l.text);
            assert.equal(l.rule, 'Adverts only');
            assert.match(l.count, /^\d+ nodes? without position$/);
            const why = sel === 'dagi' ? WHY_DAGI : WHY_BOTH;
            assert(l.title.startsWith(why + ' '), 'title: ' + l.title);
            assert(/no position, so no Danish-area filter can include/.test(l.title), 'title: ' + l.title);
          });

          await step(where + ': the "why?" button opens and closes the explanation, and the panel still clears the buttons', async () => {
            const btn = page.locator('#liveScopeWhyBtn');
            assert.equal(await btn.getAttribute('aria-expanded'), 'false');
            assert.equal(await page.locator('#liveScopeWhy').isVisible(), false, 'the explanation shows before "why?"');
            await btn.click();
            assert.equal(await btn.getAttribute('aria-expanded'), 'true');
            await page.locator('#liveScopeWhy').waitFor({ state: 'visible' });
            const text = await page.locator('#liveScopeWhy').textContent();
            assert.equal(text, (await noticeLine(page)).title);
            await assertClear(page, where + ' (explanation open)');
            await btn.click();
            assert.equal(await btn.getAttribute('aria-expanded'), 'false');
            await page.locator('#liveScopeWhy').waitFor({ state: 'hidden' });
          });

          await step(where + ': the controls grow by at most one row', async () => {
            const withSel = await bodyHeight(page);
            // One row: the taller of the notice line and the DAGI trigger,
            // plus the body's row gap.
            // When Area's own label leaves no room beside it (375 px), the
            // DAGI trigger takes a row of its own as well; only then does that
            // row count, and the notice may still add one line, no more.
            const m = await page.evaluate(() => {
              const box = (s) => { const el = document.querySelector(s); return el ? el.getBoundingClientRect() : null; };
              const gap = parseFloat(getComputedStyle(document.getElementById('liveControlsBody')).rowGap) || 0;
              const line = box('#liveScopeNotice .live-scope-notice-line');
              const trigger = box('#liveDagiFilter .dagi-trigger');
              const area = box('#liveAreaFilter .region-dropdown-trigger');
              return {
                row: Math.max(line ? line.height : 16, trigger ? trigger.height : 0) + gap,
                line: (line ? line.height : 16) + gap,
                ownRow: !!(trigger && area && trigger.top >= area.bottom),
              };
            });
            const bound = m.row + (m.ownRow ? m.line : 0);
            const plain = base[sel];
            numbers.push(where + ': body ' + plain + ' -> ' + withSel + ' px (+' + (withSel - plain) + ', bound ' + Math.ceil(bound) +
              (m.ownRow ? ': the DAGI trigger\'s own row plus one notice line' : ': one row') + ')');
            assert(withSel - plain <= bound + 1, 'grew ' + (withSel - plain) + ' px; the bound is ' + bound + ' px');
          });
        }

        await step(size + ': no page error', async () => {
          assert.deepEqual(errors, []);
        });
        await ctx.close();
      }
    }

    await step('the open or closed controls are remembered across a reload', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(BASE + '/#/live?kommune=0751');
      await liveReady(page);
      const expanded = () => page.evaluate(() => document.getElementById('liveControlsToggle').getAttribute('aria-expanded'));
      assert.equal(await expanded(), 'false', 'a first visit opens the controls');
      await page.click('#liveControlsToggle');
      assert.equal(await expanded(), 'true');
      await page.reload();
      await liveReady(page);
      assert.equal(await expanded(), 'true', 'the open controls were not remembered');
      await page.click('#liveControlsToggle');
      await page.reload();
      await liveReady(page);
      assert.equal(await expanded(), 'false', 'the closed controls were not remembered');
      await ctx.close();
    });
  } finally {
    await browser.close();
    await stop(server);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n  ' + numbers.join('\n  '));
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
