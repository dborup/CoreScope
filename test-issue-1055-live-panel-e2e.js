#!/usr/bin/env node
/**
 * E2E (#1055, owner bug report): with a Danish area (DAGI) and an Area
 * selected, the Live controls panel ("MESH LIVE") covered the right-hand
 * map buttons, and its long notice made it two lines taller.
 *
 * On its own Go server (the #1055 harness, tests/e2e-1055-live.js: the M2
 * seed, one test area AARHUS), at 1920x870, 1280x800, 768x1024, and with
 * touch at 375x560 and 360x640, light and dark, with the controls open, for
 * "Kommune: Aarhus" and for Aarhus plus Area AARHUS:
 *   1. The panel's box meets no map button (every Leaflet control, the VCR
 *      bar's buttons, the feed's show button) and neither the VCR bar nor the
 *      map credit; each button is the element at its own centre. Again with
 *      the notice's explanation open.
 *   2. The notice is one line (no wrap, nothing cut off) that names the area
 *      rule (#1055 M3) and, for DAGI, the count of nodes with no position,
 *      under From and under Touches; the explanation (the Packets wording,
 *      ScopeMemberFilter.advertsOnlyNotice plus DagiFilter.hiddenNotice) is
 *      its title and opens and closes under a "why?" button.
 *   3. The area rule selector (#1055 M3) is not shown with no filter (its
 *      computed display, #1087 review N1) and shown with one, each radio the
 *      element at its centre; at 640 px and below it shares the DAGI
 *      control's row with its short labels (#1087 review N2).
 *   4. A DAGI selection, with the selector shown, grows the controls by at
 *      most one row (the tallest of the notice line, the DAGI trigger and
 *      the selector, plus the row gap), measured on the children's boxes
 *      against the same page without it (no selection, or Area only for
 *      Area plus DAGI), and the open or closed controls are remembered
 *      across a reload.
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
const { requiredFile, startServer, stop } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AREA = { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 };
// E2E_PANEL_SIZES ("1280x800,375x560") and E2E_PANEL_THEMES ("light") run a
// subset, for a quick local check; CI runs them all.
const pick = (env, all) => process.env[env] ? all.filter(v => process.env[env].split(',').includes(String(v).replace(',', 'x'))) : all;
const SIZES = pick('E2E_PANEL_SIZES', [[1920, 870], [1280, 800], [768, 1024], [375, 560], [360, 640]]);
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
    return n && !n.hidden && (!count || /not on map/.test(n.textContent));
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

// The controls' content height, from the boxes of the body's children (a
// display: contents wrapper counts by its own children). Not scrollHeight:
// that also counts the 48 px hit areas (::after) that stick out of the
// 30 px controls.
const bodyHeight = (page) => page.evaluate(() => {
  let top = Infinity, bottom = -Infinity;
  (function walk(el) {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (getComputedStyle(c).display === 'contents') { walk(c); continue; }
      if (!c.getClientRects().length) continue;
      const r = c.getBoundingClientRect();
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
    }
  })(document.getElementById('liveControlsBody'));
  return Math.round(bottom - top);
});

// The area rule selector: shown, each radio's box, whether it is the
// element at its centre, its visible label, and the DAGI trigger's box.
const ruleSelector = (page) => page.evaluate(() => {
  const el = document.getElementById('liveAreaRule');
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  return {
    display: getComputedStyle(el).display,
    shown: el.checkVisibility(),
    radios: [].slice.call(el.querySelectorAll('[data-rule]')).map(b => {
      const r = box(b);
      const hit = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
      return { rule: b.dataset.rule, box: r, hit: !!hit && b.contains(hit), label: b.innerText.trim(), name: b.getAttribute('aria-label') };
    }),
    trigger: box(document.querySelector('#liveDagiFilter .dagi-trigger')),
  };
});

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, 'live-panel-' + name + '.png') });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1055-panel-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  const numbers = [];
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), { AARHUS: AREA });
    const BASE = server.base;
    console.log('\n#1055 — the Live panel and the map buttons (' + BASE + ')\n');

    for (const [width, height] of SIZES) {
      for (const theme of THEMES) {
        const size = width + 'x' + height + '-' + theme;
        // A phone has touch: the 48 px controls (#1087 review N2 measured
        // the selector's row with touch).
        const phone = width < 500;
        const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme, hasTouch: phone, isMobile: phone });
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
          // #1087 review N1: [hidden] alone loses to the class's display.
          const r = await ruleSelector(page);
          assert.equal(r.display, 'none', 'the area rule selector shows with no filter');
          assert.equal(r.shown, false);
          assert.equal(await page.locator('#liveAreaRule').isVisible(), false);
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

          await step(where + ': the area rule selector is shown and clickable' + (width <= 640 ? ', on the DAGI control\'s row' : ''), async () => {
            const r = await ruleSelector(page);
            assert(r.shown, 'the selector is not shown with a filter');
            assert.deepEqual(r.radios.map(b => b.name), ['From the area', 'Touches the area']);
            for (const b of r.radios) assert(b.hit, b.rule + ' is covered at its centre ' + JSON.stringify(b.box));
            if (width <= 640) {
              // #1087 review N2: no row of its own on a phone.
              for (const b of r.radios) {
                assert(Math.abs((b.box.y + b.box.h / 2) - (r.trigger.y + r.trigger.h / 2)) < 2,
                  b.rule + ' is not on the DAGI row: ' + JSON.stringify(b.box) + ' trigger ' + JSON.stringify(r.trigger));
              }
              assert.deepEqual(r.radios.map(b => b.label), ['From', 'Touches']);
            } else {
              assert.deepEqual(r.radios.map(b => b.label), ['From the area', 'Touches the area']);
            }
          });

          await step(where + ': the notice is one line with the rule and the count, under From and Touches; the explanation is its title', async () => {
            const why = sel === 'dagi' ? WHY_DAGI : WHY_BOTH;
            const check = async (rule, title) => {
              const l = await noticeLine(page);
              assert(l, 'no notice line');
              assert.equal(l.rows, 1, 'the notice runs over ' + l.rows + ' lines: ' + l.text);
              assert(!l.cut, 'the notice is cut off: ' + l.text);
              assert.equal(l.rule, rule);
              assert.match(l.count, /^\d+ nodes? not on map$/);
              assert(l.title.startsWith(title), 'title: ' + l.title);
              assert(/no position, so no Danish-area filter can include/.test(l.title), 'title: ' + l.title);
              // The "why?" link stays on the line, not wrapped under it.
              const tops = await page.evaluate(() => [document.getElementById('liveScopeLine'), document.getElementById('liveScopeWhyBtn')]
                .map(e => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
              assert(Math.abs(tops[0] - tops[1]) <= 1, '"why?" wrapped: ' + tops);
            };
            await check('From the area: adverts only', why + ' Rule: From the area. ');
            await page.click('#liveAreaRule [data-rule="touches"]');
            await page.waitForFunction(() => document.getElementById('liveScopeRule').textContent.startsWith('Touches'));
            await frames(page);
            await check('Touches the area: any type', why.replace(/: only adverts are shown.*$/, ': a packet is shown when'));
            await shot(page, width + 'x' + height + '-' + theme + '-' + sel.replace('+', '-') + '-touches');
            await page.click('#liveAreaRule [data-rule="from"]');
            await page.waitForFunction(() => document.getElementById('liveScopeRule').textContent.startsWith('From'));
            await frames(page);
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

          await step(where + ': with the selector shown, the controls grow by at most one row', async () => {
            const withSel = await bodyHeight(page);
            // One row: the tallest of the notice line, the DAGI trigger and
            // the selector, plus the body's row gap.
            const bound = await page.evaluate(() => {
              const h = (s) => { const el = document.querySelector(s); return el && el.getClientRects().length ? el.getBoundingClientRect().height : 0; };
              const gap = parseFloat(getComputedStyle(document.getElementById('liveControlsBody')).rowGap) || 0;
              return Math.max(h('#liveScopeNotice .live-scope-notice-line'), h('#liveDagiFilter .dagi-trigger'), h('#liveAreaRule [data-rule]')) + gap;
            });
            const plain = base[sel];
            numbers.push(where + ': controls ' + plain + ' -> ' + withSel + ' px (+' + (withSel - plain) + ', one row ' + Math.ceil(bound) + ')');
            assert(withSel - plain <= bound + 1, 'grew ' + (withSel - plain) + ' px; one row is ' + bound + ' px');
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
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n  ' + numbers.join('\n  '));
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
