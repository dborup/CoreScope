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
 *   2. The notice is one line that names the area rule (#1055 M3) and, for
 *      DAGI, the count of nodes with no position, under From and under
 *      Touches, with "why?" on that line (only the line's text may end in
 *      its ellipsis, and not above 640 px); the explanation (the Packets
 *      wording, ScopeMemberFilter.advertsOnlyNotice plus
 *      DagiFilter.hiddenNotice) is its title and opens and closes under
 *      "why?". Again with the widest installed font of a list that
 *      includes Apple's, Android's and Windows' system fonts and a 4-digit
 *      count, so the check depends on neither the CI fonts nor the fixture
 *      (#1092 review F1); on a phone that line gives way, and its text is
 *      cut at its box with the ellipsis, painting nothing over "why?"
 *      (#1092 review N1).
 *   3. The area rule selector (#1055 M3) is not shown with no filter (its
 *      computed display, #1087 review N1) and shown with one, each radio the
 *      element at its centre once a capped panel (#667) is scrolled to it;
 *      at 640 px and below it shares the DAGI control's row with its short
 *      labels (#1087 review N2), also beside a long kommune name
 *      (Ringkøbing-Skjern, Lyngby-Taarbæk; #1092 review F3).
 *   4. A DAGI selection, with the selector shown, grows the controls by at
 *      most one row (the tallest of the notice's row, the DAGI trigger and
 *      the selector, plus the row gap), measured on the children's boxes
 *      against the same page without it (no selection, or Area only for
 *      Area plus DAGI), and the open or closed controls are remembered
 *      across a reload.
 *   5. Phones, real taps from a cold start with the widest font: after an
 *      Area pick and after a DAGI pick (which closes the panel; the gear
 *      opens it again) the selector and the notice are in the panel's
 *      visible part without a scroll (#1092 review F2); "why?" is a 48 px
 *      target (#1092 review F4); a cleared filter closes the explanation,
 *      so the next pick shows the line alone (#1092 review F5).
 *   6. At 1024x768 the open panel fits after an Area pick; a shorter window
 *      that caps it later, with the selector under its fold (a height
 *      measured on the page, #1092 review B1), does not scroll it to the
 *      selector (#1092 review N2: the reveal after a pick ends once the
 *      panel fits).
 * The phone sizes (2-5) run in Chromium and, when it launches, in WebKit
 * (the iPhone Safari engine); a WebKit that does not launch is reported
 * and skipped (CI installs Chromium only).
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1055-live-panel-e2e.js
 * Optional: E2E_PORT_BASE (default 13900), E2E_FIXTURE_DB, SCREENSHOT_DIR
 * (writes one screenshot per size, theme and selection), E2E_PANEL_SIZES,
 * E2E_PANEL_THEMES and E2E_PANEL_ENGINES (a subset, comma-separated, e.g.
 * 1280x800, light and chromium).
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const playwright = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, startServer, stop, tapInPlace } = require('./tests/e2e-1055-live');
const { tapWhenSettled } = require('./tests/e2e-tap');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AREA = { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 };
// E2E_PANEL_SIZES ("1280x800,375x560") and E2E_PANEL_THEMES ("light") run a
// subset, for a quick local check; CI runs them all.
const pick = (env, all) => process.env[env] ? all.filter(v => process.env[env].split(',').includes(String(v).replace(',', 'x'))) : all;
const SIZES = pick('E2E_PANEL_SIZES', [[1920, 870], [1280, 800], [768, 1024], [375, 560], [360, 640]]);
const THEMES = pick('E2E_PANEL_THEMES', ['light', 'dark']);
const ENGINES = pick('E2E_PANEL_ENGINES', ['chromium', 'webkit']);
// #1092 review F1: the notice line was sized on the CI fonts. These are the
// system fonts of the platforms that open Live (Apple, Android, Windows,
// Linux) and a few wide ones; the widest one installed is forced.
const FONTS = ['-apple-system', 'BlinkMacSystemFont', '"SF Pro Text"', '"Segoe UI"', 'Roboto', '"Helvetica Neue"',
  'Arial', '"Liberation Sans"', '"DejaVu Sans"', '"Noto Sans"', 'Verdana', 'Tahoma', 'FreeSans'];
const LONG_COUNT = 1234;
// The real-tap runs (#1092 review F2): the phone sizes, and 375x500, where
// the panel is capped with the selector under its fold on every font.
const TAP_SIZES = pick('E2E_PANEL_TAP_SIZES', [[375, 560], [360, 640], [375, 500]]);
// #1092 review F3: the longest kommune names.
const LONG_KOMMUNER = [['0760', 'Ringkøbing-Skjern'], ['0173', 'Lyngby-Taarbæk']];
const WHY_DAGI = 'Danish-area filter: only adverts are shown, because other packets do not name their sender.';
const WHY_BOTH = 'Area and Danish-area filters: only adverts are shown, because other packets do not name their sender.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// WebKit takes 5-15 s on a slow VM to get Live ready.
async function liveReady(page) {
  try {
    await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler() &&
      window._liveMemberScopesReady && window._liveMemberScopesReady(), null, { timeout: 45000 });
  } catch (e) {
    const st = await page.evaluate(() => ({ hash: location.hash, ws: !!(window._liveWSHandler && window._liveWSHandler()),
      scopes: !!(window._liveMemberScopesReady && window._liveMemberScopesReady()) })).catch(x => String(x));
    throw new Error('Live not ready: ' + JSON.stringify(st) + '; ' + e.message.split('\n')[0]);
  }
  await page.waitForSelector('#liveControlsToggle', { state: 'attached', timeout: 20000 });
}

// The page's errors. WebKit reports each fetch a navigation or reload
// cancels as an error "Fetch API cannot load <url> due to access control
// checks", also for the page's own origin; those are the test's reloads.
function pageErrors(page) {
  const errors = [];
  page.on('pageerror', e => {
    const text = String(e);
    if (!/^(TypeError: )?Fetch API cannot load .+ due to access control checks\.$/.test(text)) errors.push(text);
  });
  return errors;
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

// The notice's one line: its text rects share one centre line, "why?" is
// on it; whether the line's text ends in its ellipsis; the boxes of "why?",
// the notice and the panel.
const noticeLine = (page) => page.evaluate(() => {
  const line = document.querySelector('#liveScopeNotice .live-scope-notice-line');
  if (!line) return null;
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const mid = (e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
  const range = document.createRange();
  range.selectNodeContents(line);
  const tops = new Set([].slice.call(range.getClientRects()).filter(r => r.width > 0).map(r => Math.round(r.top + r.height / 2)));
  const btn = document.getElementById('liveScopeWhyBtn');
  const part = (id) => document.getElementById(id).textContent;
  return {
    text: line.textContent, rule: part('liveScopeRule'), count: part('liveScopeCount'), title: line.title,
    rows: tops.size, mids: [mid(line), mid(btn)],
    ellipsis: line.scrollWidth > line.clientWidth + 1,
    whyCut: btn.scrollWidth > btn.clientWidth + 1,
    why: box(btn), notice: box(document.getElementById('liveScopeNotice')), panel: box(document.getElementById('liveHeader')),
    font: getComputedStyle(line).fontFamily,
  };
});

// One line with "why?" on it, whole, inside the notice and the panel.
function assertOneLine(l, where) {
  assert(l, where + ': no notice line');
  assert.equal(l.rows, 1, where + ': the notice runs over ' + l.rows + ' lines: ' + l.text);
  assert(Math.abs(l.mids[0] - l.mids[1]) <= 1, where + ': "why?" wrapped: ' + l.mids + ' (' + l.font + ')');
  assert(!l.whyCut, where + ': "why?" is cut off');
  const right = (b) => b.x + b.w;
  assert(right(l.why) <= right(l.notice) + 0.5 && right(l.notice) <= right(l.panel) + 0.5,
    where + ': "why?" ' + JSON.stringify(l.why) + ' sticks out of the notice ' + JSON.stringify(l.notice) + ' or the panel ' + JSON.stringify(l.panel));
}

// #1092 review N1: a line that gives way ends in its ellipsis, cut at its
// box (text-overflow draws nothing without overflow: hidden), so its text
// paints nothing past the box, over the gap and "why?": the strip from the
// line's right edge to the end of the notice's row is the same picture with
// the line shown and hidden.
async function assertEllipsis(page, where) {
  const strip = await page.evaluate(() => {
    const line = document.getElementById('liveScopeLine');
    const l = line.getBoundingClientRect();
    const head = document.querySelector('#liveScopeNotice .live-scope-notice-head').getBoundingClientRect();
    const x = Math.ceil(l.right), y = Math.floor(head.top);
    return { textOverflow: getComputedStyle(line).textOverflow, clip: { x, y, width: Math.floor(head.right) - x, height: Math.ceil(head.bottom) - y } };
  });
  assert.equal(strip.textOverflow, 'ellipsis', where + ': the line is cut without its ellipsis');
  const picture = () => page.screenshot({ clip: strip.clip, animations: 'disabled', caret: 'hide' });
  const lineShown = (on) => page.evaluate(on => { document.getElementById('liveScopeLine').style.visibility = on ? '' : 'hidden'; }, on);
  const shown = await picture();
  await lineShown(false);
  const hidden = await picture();
  await lineShown(true);
  assert(shown.equals(hidden), where + ': the line\'s text paints past its box ' + JSON.stringify(strip.clip) + ', over "why?"');
}

// #1092 review F1: the widest of FONTS for the notice's text, forced on the
// page (an installed font wins over a fallback; a missing one measures as
// the fallback, so it never wins by being missing).
async function forceWidestFont(page) {
  const font = await page.evaluate((fonts) => {
    const text = 'Touches the area: any type \u00b7 1234 nodes not on map why?'; // the longest line
    const ctx = document.createElement('canvas').getContext('2d');
    let best = '', most = 0;
    for (const f of fonts) {
      ctx.font = '11px ' + f + ', sans-serif';
      const w = ctx.measureText(text).width;
      if (w > most + 0.01) { most = w; best = f; }
    }
    const style = document.createElement('style');
    style.id = 'e2e-widest-font';
    style.textContent = ':root { --font: ' + best + ', sans-serif !important; }';
    document.head.appendChild(style);
    return best + ' (' + Math.round(most) + ' px)';
  }, FONTS);
  await frames(page);
  return font;
}

// A capped panel (#667) scrolls; scroll it to the control, as a user would,
// before the control is checked at its centre (#1092 review F2: the
// assertion was about a panel that fits).
const scrollPanelTo = (page, sel) => page.evaluate((sel) => {
  const body = document.getElementById('liveControlsBody');
  const el = document.querySelector(sel);
  const r = el.getBoundingClientRect(), b = body.getBoundingClientRect();
  const top = b.top + body.clientTop, bottom = top + body.clientHeight;
  if (r.bottom > bottom) body.scrollTop += Math.min(r.bottom - bottom, r.top - top);
  else if (r.top < top) body.scrollTop -= top - r.top;
}, sel);

// #1092 review F2: the controls in the panel's visible part (its capped,
// scrolled body) and on screen, each the element at its centre, without a
// scroll.
const inPanelView = (page, sels) => page.evaluate((sels) => {
  const body = document.getElementById('liveControlsBody');
  const b = body.getBoundingClientRect();
  const top = b.top + body.clientTop, bottom = top + body.clientHeight;
  const capped = document.getElementById('liveControls').classList.contains('is-capped');
  return {
    capped, scrollTop: body.scrollTop, box: [Math.round(top), Math.round(bottom)],
    out: sels.map(s => {
      const el = document.querySelector(s);
      if (!el) return s + ' missing';
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const bad = r.top < top - 0.5 || r.bottom > bottom + 0.5 || r.bottom > innerHeight || !hit || !el.contains(hit);
      return bad ? s + ' ' + JSON.stringify([Math.round(r.top), Math.round(r.bottom)]) + ' at its centre: ' + (hit ? hit.id || hit.className : null) : '';
    }).filter(Boolean),
  };
}, sels);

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
    triggerText: document.querySelector('#liveDagiFilter .dagi-trigger').textContent,
    panelRight: document.getElementById('liveControlsBody').getBoundingClientRect().right,
  };
});

// At 640 px and below the selector shares the DAGI row (#1087 review N2).
function assertSharedRow(r, where) {
  for (const b of r.radios) {
    assert(Math.abs((b.box.y + b.box.h / 2) - (r.trigger.y + r.trigger.h / 2)) < 2,
      where + ': ' + b.rule + ' is not on the DAGI row: ' + JSON.stringify(b.box) + ' trigger ' + JSON.stringify(r.trigger));
    assert(b.box.x + b.box.w <= r.panelRight + 0.5, where + ': ' + b.rule + ' sticks out of the panel');
  }
  assert.deepEqual(r.radios.map(b => b.label), ['From', 'Touches']);
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, 'live-panel-' + name + '.png') });
}

// WebKit may not be installed (CI installs Chromium only) or may miss its
// system libraries; that is reported, not failed.
async function launch(engine) {
  try {
    return await playwright[engine].launch(engine === 'chromium' ? {
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    } : {});
  } catch (e) {
    if (engine === 'chromium') throw e;
    console.log('\n  - ' + engine + ' did not launch, its runs are skipped: ' + String(e && e.message || e).split('\n')[0]);
    return null;
  }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1055-panel-'));
  let server = null, browser = null;
  const numbers = [];
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), { AARHUS: AREA });
    const BASE = server.base;
    console.log('\n#1055 — the Live panel and the map buttons (' + BASE + ')\n');

    for (const engine of ENGINES) {
      browser = await launch(engine);
      if (!browser) continue;
      // WebKit stands in for iPhone Safari: the phone sizes only.
      const sizes = engine === 'chromium' ? SIZES : SIZES.filter(([w]) => w < 500);
      for (const [width, height] of sizes) {
        for (const theme of THEMES) {
          await sizeRun(browser, BASE, engine, width, height, theme, numbers);
        }
      }
      for (const [width, height] of TAP_SIZES) {
        await phoneTaps(browser, BASE, engine, width, height, numbers);
      }
      if (engine === 'chromium') {
        await reloadRun(browser, BASE);
        await desktopRevealRun(browser, BASE, numbers);
      }
      await browser.close();
      browser = null;
    }
  } finally {
    if (browser) await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n  ' + numbers.join('\n  '));
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

// Everything at one size and theme, the controls open.
async function sizeRun(browser, BASE, engine, width, height, theme, numbers) {
  const size = (engine === 'chromium' ? '' : engine + ' ') + width + 'x' + height + '-' + theme;
  // A phone has touch: the 48 px controls (#1087 review N2 measured the
  // selector's row with touch).
  const phone = width < 500;
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme, hasTouch: phone, isMobile: phone });
  await ctx.addInitScript(t => {
    if (sessionStorage.getItem('e2e-seeded')) return;
    sessionStorage.setItem('e2e-seeded', '1');
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('live-controls-expanded', 'true');
  }, theme);
  const page = await ctx.newPage();
  const errors = pageErrors(page);
  const shotName = (sel, more) => (engine === 'chromium' ? '' : engine + '-') + width + 'x' + height + '-' + theme + '-' + sel.replace('+', '-') + (more || '');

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
      await shot(page, shotName(sel));
      await assertClear(page, where);
    });

    await step(where + ': the area rule selector is shown and clickable' + (width <= 640 ? ', on the DAGI control\'s row' : ''), async () => {
      await scrollPanelTo(page, '#liveAreaRule');
      const r = await ruleSelector(page);
      assert(r.shown, 'the selector is not shown with a filter');
      assert.deepEqual(r.radios.map(b => b.name), ['From the area', 'Touches the area']);
      for (const b of r.radios) assert(b.hit, b.rule + ' is covered at its centre ' + JSON.stringify(b.box));
      if (width <= 640) assertSharedRow(r, where); // #1087 review N2: no row of its own on a phone
      else assert.deepEqual(r.radios.map(b => b.label), ['From the area', 'Touches the area']);
    });

    await step(where + ': the notice is one line with the rule and the count, under From and Touches; the explanation is its title', async () => {
      const why = sel === 'dagi' ? WHY_DAGI : WHY_BOTH;
      const check = async (rule, title) => {
        const l = await noticeLine(page);
        assertOneLine(l, where);
        // Only a phone's line may give way to its ellipsis (#1092 review F1).
        if (width > 640) assert(!l.ellipsis, 'the notice is cut off: ' + l.text);
        assert.equal(l.rule, rule);
        assert.match(l.count, /^\d+ nodes? not on map$/);
        assert(l.title.startsWith(title), 'title: ' + l.title);
        assert(/no position, so no Danish-area filter can include/.test(l.title), 'title: ' + l.title);
      };
      await scrollPanelTo(page, '#liveAreaRule');
      await check('From the area: adverts only', why + ' Rule: From the area. ');
      await page.click('#liveAreaRule [data-rule="touches"]');
      await page.waitForFunction(() => document.getElementById('liveScopeRule').textContent.startsWith('Touches'));
      await frames(page);
      await check('Touches the area: any type', why.replace(/: only adverts are shown.*$/, ': a packet is shown when'));
      await shot(page, shotName(sel, '-touches'));
      await page.click('#liveAreaRule [data-rule="from"]');
      await page.waitForFunction(() => document.getElementById('liveScopeRule').textContent.startsWith('From'));
      await frames(page);
    });

    await step(where + ': the "why?" button opens and closes the explanation, and the panel still clears the buttons', async () => {
      const btn = page.locator('#liveScopeWhyBtn');
      assert.equal(await btn.getAttribute('aria-expanded'), 'false');
      assert.equal(await page.locator('#liveScopeWhy').isVisible(), false, 'the explanation shows before "why?"');
      await scrollPanelTo(page, '#liveScopeWhyBtn');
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
      // One row: the tallest of the notice's row, the DAGI trigger and the
      // selector, plus the body's row gap.
      const bound = await page.evaluate(() => {
        const h = (s) => { const el = document.querySelector(s); return el && el.getClientRects().length ? el.getBoundingClientRect().height : 0; };
        const gap = parseFloat(getComputedStyle(document.getElementById('liveControlsBody')).rowGap) || 0;
        return Math.max(h('#liveScopeNotice .live-scope-notice-head'), h('#liveDagiFilter .dagi-trigger'), h('#liveAreaRule [data-rule]')) + gap;
      });
      const plain = base[sel];
      numbers.push(where + ': controls ' + plain + ' -> ' + withSel + ' px (+' + (withSel - plain) + ', one row ' + Math.ceil(bound) + ')');
      assert(withSel - plain <= bound + 1, 'grew ' + (withSel - plain) + ' px; one row is ' + bound + ' px');
    });
  }

  // #1092 review F1: Apple's system font made "why?" wrap. The widest
  // installed font and a 4-digit count: still one line with "why?" on it,
  // and the panel still clears the map buttons.
  await step(size + ': with the widest font and a ' + LONG_COUNT + ' count the notice is one line with "why?" on it, cut with its ellipsis', async () => {
    const font = await forceWidestFont(page);
    await page.evaluate((n) => { window.DagiFilter.hiddenCount = () => Promise.resolve(n); }, LONG_COUNT);
    let cut = 0;
    for (const rule of ['touches', 'from']) {
      await scrollPanelTo(page, '#liveAreaRule');
      await page.click('#liveAreaRule [data-rule="' + rule + '"]'); // renders the notice again
      await page.waitForFunction(n => document.getElementById('liveScopeCount').textContent === n + ' nodes not on map', LONG_COUNT);
      await frames(page);
      const l = await noticeLine(page);
      assertOneLine(l, size + ' ' + rule + ', ' + font);
      if (l.ellipsis) await assertEllipsis(page, size + ' ' + rule + ', ' + font);
      cut += l.ellipsis;
      numbers.push(size + ' ' + rule + ': widest font ' + font + ', notice ' + Math.round(l.notice.w) + ' px' + (l.ellipsis ? ', the line ends in its ellipsis' : ''));
    }
    // On a phone the longest line gives way, so its ellipsis is checked
    // (#1092 review N1).
    if (width <= 640) assert(cut, size + ': with ' + font + ' and a ' + LONG_COUNT + ' count no line gave way; its ellipsis went unchecked');
    await shot(page, shotName('widest-font'));
    await assertClear(page, size + ' widest font');
    if (width <= 640) assertSharedRow(await ruleSelector(page), size + ' widest font');
  });

  if (width <= 640) {
    // #1092 review F3: a long kommune name gives way (its ellipsis) before
    // the selector would leave the DAGI row.
    for (const [code, name] of LONG_KOMMUNER) {
      await step(size + ': Kommune ' + name + ', the selector stays on the DAGI row', async () => {
        await page.evaluate(() => localStorage.removeItem('meshcore-area-filter'));
        await page.goto(BASE + '/#/live?kommune=' + code);
        await page.reload();
        await liveReady(page);
        await openControls(page);
        await noticeSettled(page);
        await scrollPanelTo(page, '#liveAreaRule');
        const r = await ruleSelector(page);
        assert(r.triggerText.includes(name), 'the trigger reads ' + r.triggerText);
        assertSharedRow(r, size + ' ' + name);
        for (const b of r.radios) assert(b.hit, b.rule + ' is covered at its centre ' + JSON.stringify(b.box));
        await shot(page, shotName('kommune-' + code));
      });
    }
  }

  await step(size + ': no page error', async () => {
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

// #1092 review F2, F4, F5: a phone, real taps from a cold start on Home,
// with the widest font (more rows, so the panel is capped sooner).
async function phoneTaps(browser, BASE, engine, width, height, numbers) {
  const where = (engine === 'chromium' ? '' : engine + ' ') + width + 'x' + height + ' taps';
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  const errors = pageErrors(page);
  const SCOPE = ['#liveAreaRule [data-rule="from"]', '#liveAreaRule [data-rule="touches"]', '#liveScopeLine', '#liveScopeWhyBtn'];
  const expectInView = async (after) => {
    await frames(page);
    const v = await inPanelView(page, SCOPE);
    numbers.push(where + ', after ' + after + ': ' + (v.capped ? 'capped, scrolled to ' + v.scrollTop + ' px' : 'not capped'));
    assert.deepEqual(v.out, [], 'after ' + after + ', under the panel\'s fold ' + JSON.stringify(v.box) + ' (scrollTop ' + v.scrollTop + ')');
  };
  const whyState = () => page.evaluate(() => ({
    expanded: document.getElementById('liveScopeWhyBtn').getAttribute('aria-expanded'),
    open: !document.getElementById('liveScopeWhy').hidden,
  }));

  await step(where + ': after an Area pick and a DAGI pick the selector and the notice are in view, without a scroll', async () => {
    await page.goto(BASE + '/#/home');
    await tapWhenSettled(page, '.bottom-nav [data-route="live"]');
    await page.waitForFunction(() => location.hash.startsWith('#/live'));
    await liveReady(page);
    await tapInPlace(page, '#liveControlsToggle');
    await page.waitForSelector('#liveAreaFilter .region-dropdown-trigger', { state: 'visible' });
    numbers.push(where + ': widest font ' + await forceWidestFont(page));
    await tapInPlace(page, '#liveAreaFilter .region-dropdown-trigger');
    await tapInPlace(page, '#liveAreaFilter [data-area="AARHUS"]', 20); // the 28 px menu rows are older (K2)
    await noticeSettled(page, false);
    await expectInView('the Area pick');
    await tapInPlace(page, '#liveDagiFilter .dagi-trigger');
    await page.waitForSelector('#liveDagiFilter .dagi-panel:not([hidden])');
    await page.fill('#liveDagiFilter .dagi-search', 'aar');
    await page.waitForFunction(() => { const t = document.querySelector('#liveDagiFilter .dagi-tabs'); return !!t && t.hidden; });
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#liveDagiFilter .dagi-option')].find(x => !x.hidden && /^Aarhus\b/.test(x.textContent));
      b.setAttribute('data-e2e-pick', '1');
    });
    await tapInPlace(page, '#liveDagiFilter [data-e2e-pick="1"]');
    await page.waitForFunction(() => /[?&]kommune=0751(&|$)/.test(location.hash));
    // A DAGI pick closes the panel on a phone (#740 M3b); the gear opens it.
    await page.waitForFunction(() => document.getElementById('liveControlsToggle').getAttribute('aria-expanded') === 'false');
    await liveReady(page);
    await tapInPlace(page, '#liveControlsToggle');
    await noticeSettled(page);
    await shot(page, (engine === 'chromium' ? '' : engine + '-') + width + 'x' + height + '-taps-picked');
    await expectInView('the DAGI pick and the gear');
  });

  await step(where + ': "why?" has a 48 px hit area that takes no tap from the controls around it, and a tap at its edge opens the explanation', async () => {
    await frames(page);
    const t = await page.evaluate(() => {
      const btn = document.getElementById('liveScopeWhyBtn');
      const r = btn.getBoundingClientRect();
      const cy = r.top + r.height / 2;
      // The 48 x 48 px square that ends at the link's right edge.
      const pts = [];
      for (const dx of [1, 12, 24, 36, 47]) for (const dy of [-23, -12, 0, 12, 23]) pts.push([r.right - dx, cy + dy]);
      // A point is "why?"'s, or another control's (the DAGI row's controls
      // stay on top where the square reaches into their row), never dead.
      const CONTROL = 'button, input, select, label, a, [role="radio"]';
      let own = 0, edge = null;
      // Points past the panel's visible part (a capped body's fold) are the
      // map's. The box's right and bottom edges are outside it: at y = the
      // body's bottom, elementFromPoint is under the fold (#1092 review N-b:
      // on macOS at 375x560 the fold fell on the square's +12 px row).
      const body = document.getElementById('liveControlsBody').getBoundingClientRect();
      const inPanel = ([x, y]) => x >= body.left && x < body.right && y >= body.top && y < body.bottom;
      const missed = pts.filter(inPanel).filter(([x, y]) => {
        const h = document.elementFromPoint(x, y);
        if (h && btn.contains(h)) {
          own++;
          // The tap below goes to a point of the hit area off the link's box.
          // The tap: left of the link on its centre line (over the line's
          // text), off its box and away from the rows above and below.
          if (y === cy && x < r.left && (!edge || x < edge[0])) edge = [x, y];
          return false;
        }
        return !h || !h.closest(CONTROL) || !h.closest('#liveControlsBody');
      });
      // Every other control keeps its whole box (inset 1 px), on a 6 px grid.
      const covered = [].slice.call(document.querySelectorAll(
        '#liveControlsBody button, #liveControlsBody input, #liveControlsBody select, #liveControlsBody label'))
        .filter(el => el !== btn && el.getClientRects().length && el.getBoundingClientRect().width > 0)
        .filter(el => {
          const b = el.getBoundingClientRect();
          for (let x = b.left + 1; x < b.right - 1; x += 6) for (let y = b.top + 1; y < b.bottom - 1; y += 6) {
            const h = document.elementFromPoint(x, y);
            if (h && btn.contains(h)) return true;
          }
          return false;
        }).map(el => el.id || el.getAttribute('aria-label') || el.textContent.trim());
      return { box: [r.left, r.top, r.width, r.height].map(Math.round), missed: missed.map(p => p.map(Math.round)), own, of: pts.filter(inPanel).length, covered, edge };
    });
    numbers.push(where + ': "why?" ' + JSON.stringify(t.box) + ', ' + t.own + ' of ' + t.of + ' points of its 48 px square are its own, the rest another control\'s');
    assert.deepEqual(t.missed, [], 'these points of the 48 px square are neither "why?" nor a control; "why?" is ' + JSON.stringify(t.box));
    assert.deepEqual(t.covered, [], 'the hit area covers these controls');
    assert(t.edge, 'no point of the hit area left of the link');
    numbers.push(where + ': tapped "why?" at ' + t.edge.map(Math.round) + ', its box ' + JSON.stringify(t.box));
    await page.touchscreen.tap(t.edge[0], t.edge[1]);
    await page.waitForFunction(() => !document.getElementById('liveScopeWhy').hidden, null, { timeout: 5000 });
    assert.deepEqual(await whyState(), { expanded: 'true', open: true });
  });

  await step(where + ': a cleared filter closes the explanation; the next pick shows the line alone', async () => {
    await tapInPlace(page, '#liveDagiFilter .dagi-clear');
    await page.waitForFunction(() => !/kommune=/.test(location.hash));
    assert.deepEqual(await whyState(), { expanded: 'true', open: true }, 'Area still filters: the explanation stays (the step before opens it)');
    await tapInPlace(page, '#liveAreaFilter .region-dropdown-trigger');
    await tapInPlace(page, '#liveAreaFilter [data-area="__all__"]', 20);
    await page.waitForFunction(() => document.getElementById('liveScopeNotice').hidden);
    assert.deepEqual(await whyState(), { expanded: 'false', open: false });
    await tapInPlace(page, '#liveAreaFilter .region-dropdown-trigger');
    await tapInPlace(page, '#liveAreaFilter [data-area="AARHUS"]', 20);
    await noticeSettled(page, false);
    assert.deepEqual(await whyState(), { expanded: 'false', open: false }, 'the explanation came back open');
    await expectInView('a second Area pick');
  });

  await step(where + ': no page error', async () => {
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function reloadRun(browser, BASE) {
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
}

// #1092 review N2: on a desktop the open panel fits after a pick, so the
// pick reveals nothing; once its rows are in (the outline toggle), a later
// cap, here a shorter window, is not the pick's and leaves the panel's scroll
// alone.
async function desktopRevealRun(browser, BASE, numbers) {
  await step('1024x768: after an Area pick on a panel that fits, a shorter window does not scroll the panel to the selector', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    await ctx.addInitScript(() => localStorage.setItem('live-controls-expanded', 'true'));
    const page = await ctx.newPage();
    const errors = pageErrors(page);
    await page.goto(BASE + '/#/live');
    await liveReady(page);
    await openControls(page);
    await page.click('#liveAreaFilter .region-dropdown-trigger');
    await page.click('#liveAreaFilter [data-area="AARHUS"]');
    await noticeSettled(page, false);
    await page.waitForSelector('#liveSelectedAreaLabel', { state: 'visible' }); // the pick's last row
    await frames(page);
    const SCOPE = ['#liveAreaRule [data-rule="from"]'];
    const fits = await inPanelView(page, SCOPE);
    assert(!fits.capped, 'the panel is capped at 1024x768');
    // #1092 review B1: a fixed 300 px, read two frames after the resize,
    // found the panel not capped on CI and on macOS. The height comes from
    // this page instead, and the read waits for the cap (below). A capped
    // body ends at least the VCR bar's height plus a 12 px gutter above the
    // viewport's bottom (fit() in live.js: the reserve is the bar, or more
    // for the page's bottom offset and the map credit), so in a window as
    // tall as the selector's top plus the bar it ends 12 px or more above
    // the selector, on any font. A shorter window only narrows the header
    // (#666), which can only move the selector down.
    const height = await page.evaluate((sel) => {
      const bar = document.getElementById('vcrBar');
      const barH = bar && bar.getClientRects().length ? bar.getBoundingClientRect().height : 0;
      return Math.floor(document.querySelector(sel).getBoundingClientRect().top + barH);
    }, SCOPE[0]);
    assert(height > 0 && height < 768, 'no height under 768 that caps the panel: ' + height);
    await page.setViewportSize({ width: 1024, height });
    // The header narrows and the cap follows over a few frames: wait for the
    // cap with the selector under the fold at scrollTop 0 (unscrolled
    // positions, so a reveal's scroll does not hide it), then two frames for
    // any later fit.
    await page.waitForFunction((sel) => {
      const body = document.getElementById('liveControlsBody');
      const fold = body.getBoundingClientRect().top + body.clientTop + body.clientHeight;
      return document.getElementById('liveControls').classList.contains('is-capped') &&
        document.querySelector(sel).getBoundingClientRect().bottom + body.scrollTop > fold + 0.5;
    }, SCOPE[0], { timeout: 5000 }).catch(async () => {
      throw new Error('1024x' + height + ' does not cap the panel with the selector under its fold: ' + JSON.stringify(await inPanelView(page, SCOPE)));
    });
    await frames(page);
    await frames(page);
    const v = await inPanelView(page, SCOPE);
    numbers.push('1024x768 -> 1024x' + height + ' after an Area pick: ' + (v.capped ? 'capped' : 'not capped') + ', scrollTop ' + v.scrollTop + ', ' + (v.out.length ? 'the selector under the fold' : 'the selector in view'));
    assert.equal(v.scrollTop, 0, 'the panel scrolled to the selector after the window got shorter');
    // The selector is under the fold, so a reveal would have scrolled.
    assert(v.capped && v.out.length, 'the shorter window does not hide the selector under the panel\'s fold: ' + JSON.stringify(v));
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

main().catch(e => { console.error(e); process.exit(1); });
