#!/usr/bin/env node
/* #1730 — phones: the buttons and links the release walk (#1726) measured
 * under 40 px get a touch area of at least 40 px, or as much as their
 * neighbours leave, without longer lists and with desktop unchanged.
 *
 * Against a running server (BASE_URL, default http://localhost:13581) on the
 * CI-prepared fixture, nothing stubbed. A touch area is measured, not read
 * from CSS (tests/e2e-hit-area.js): from the control's centre the walk goes out 1 px at a time
 * while document.elementFromPoint() still lands on the control, so an
 * invisible ::after pad and padding both count, and whatever covers the
 * control (the top bar, a neighbour) does not.
 *
 *   375x560 touch, light and dark:
 *     T1 Packets: "Path symbols" fills the gap between the top bar and the
 *        table header (35 px; its 40 px pad is cut by the top bar).
 *     T2 Packet detail sheet: the close button is 44x44 to hit while its
 *        circle stays 32 px; "Show raw bytes" is >= 40 px.
 *     T3 Map: the map-controls gear is >= 44x44 to hit (already so on
 *        master, by a pad the walk does not see; kept as a guard).
 *     T4 Customizer: the close button is >= 44x44.
 *     T5 Observers: "Compare observers" >= 44 px; "N without position"
 *        >= 40 px while the summary keeps its height. Observer detail: the
 *        compare picker is 48 px, as the time-range select beside it.
 *     T6 Analytics: the 1/2/3-byte buttons, Prefix Tool's Check and
 *        Generate, Perf's Reset Stats and Refresh are >= 44 px. A node link
 *        that is alone in a table cell (Topology, Nodes, Distance) takes a
 *        tap anywhere in its cell, and nowhere outside it.
 *     Every control a neighbour of these (48 px around) still takes a tap
 *     at its own inner corners, so no area steals one.
 *     Rows: the tables of these pages have the same row heights as at the
 *     same size with a mouse (the coarse-pointer rules add no height).
 *   1280x800 mouse: the same controls keep the size they have on master,
 *     and their touch area is their own box (no pad).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1730-touch-targets-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');
const { hitArea, stolenTaps, fmtHit } = require('./tests/e2e-hit-area');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PHONE = { width: 375, height: 560 };
const DESKTOP = { width: 1280, height: 800 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function newPage(browser, viewport, touch, theme) {
  const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await pinPacketsTimeWindow(ctx); // Packets needs rows however long after the freshen this runs
  await ctx.addInitScript((t) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        localStorage.setItem('meshcore-theme', t);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }
    } catch (_) {}
  }, theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

async function open(page, hash, ready) {
  await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(ready, { state: 'visible', timeout: 20000 });
}

// The touch area and stolen taps come from the shared helper
// (tests/e2e-hit-area.js). measure scrolls the control into the middle of
// the screen first, unless noScroll.
const measure = (page, sel, opts) => hitArea(page, sel, { nth: (opts && opts.nth) || 0, scroll: !(opts && opts.noScroll) });

// neighboursKeepTheirs: every other visible control within 48 px of the
// control still gets a tap at its own inner corners (2.5 px in). A control
// under the sheet or panel the control is on (the rows behind the detail
// sheet) is not a neighbour.
async function neighboursKeepTheirs(page, sel, nth) {
  const bad = await stolenTaps(page, sel, { nth: nth || 0, closest: '.mobile-detail-sheet, .cust-overlay' });
  assert(!bad.length, sel + ' takes taps meant for: ' + bad.join('; '));
}

async function minHit(page, sel, w, h, opts) {
  const a = await measure(page, sel, opts);
  assert(a && a.hit, sel + ': ' + fmtHit(a));
  assert(a.hit.h >= h && a.hit.w >= w, sel + ' touch area ' + a.hit.w + 'x' + a.hit.h + ', want >= ' + w + 'x' + h + ' ' + fmtHit(a));
  await neighboursKeepTheirs(page, sel, opts && opts.nth);
  return a;
}

async function firstObserver() {
  const r = await fetch(BASE + '/api/observers');
  const j = await r.json();
  return (j.observers || j)[0].id;
}

async function openSheet(page) {
  await open(page, '#/packets', '#pktBody tr[data-hash]');
  await page.locator('#pktBody tr[data-hash]').first().tap();
  await page.waitForSelector('#mobileSheetClose', { state: 'visible', timeout: 10000 });
}

async function openCustomizer(page, touch) {
  await open(page, '#/home', touch ? '.bottom-nav-tab[data-route="more"]' : '.top-nav');
  if (touch) {
    await page.locator('.bottom-nav-tab[data-route="more"]').tap();
    await page.locator('.bottom-nav-sheet-item', { hasText: /ustomi/ }).first().tap();
  } else {
    await page.locator('#customizeToggle').click();
  }
  await page.waitForSelector('.cust-close', { state: 'visible', timeout: 10000 });
}

// Row heights of every visible table on the page, in order.
// Not the two spacers of the Packets list: they hold the height of the rows
// that are not drawn, so they follow how many are, not how tall a row is.
async function rowHeights(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('tbody tr:not(#vscroll-top):not(#vscroll-bottom)')).filter((r) => r.getClientRects().length).slice(0, 400)
    .map((r) => Math.round(r.getBoundingClientRect().height * 10) / 10));
}

async function phone(browser, theme, obsId) {
  const P = async (fn) => { const s = await newPage(browser, PHONE, true, theme); try { await fn(s.page); assert(!s.errors.length, s.errors.join('\n')); } finally { await s.ctx.close(); } };
  const tag = ' (375x560 ' + theme + ')';

  await step('T1 Packets "Path symbols" fills the gap above the table' + tag, () => P(async (page) => {
    await open(page, '#/packets', '.path-symbols-legend > summary');
    const a = await measure(page, '.path-symbols-legend > summary', { noScroll: true });
    assert(a && a.hit, fmtHit(a));
    const top = await page.evaluate(() => document.querySelector('.top-nav').getBoundingClientRect().bottom);
    const pill = await page.evaluate(() => { const p = document.querySelector('.col-hidden-pill'); return p && p.getClientRects().length ? p.getBoundingClientRect().top : null; });
    assert(a.hit.top <= top + 1, 'area starts ' + a.hit.top + ', the top bar ends ' + top + ' ' + fmtHit(a));
    if (pill !== null) assert(a.hit.bottom < pill, 'area reaches the "+N hidden" pill: ' + a.hit.bottom + ' >= ' + pill);
    // 35 px from the top bar to the table header; measured from the centre
    // in whole pixels that is 33.
    assert(a.hit.h >= 33, 'touch area ' + a.hit.h + ' px ' + fmtHit(a));
    assert(Math.abs(a.box.h - 15) < 1.5, 'the summary\'s own box changed: ' + fmtHit(a));
    await neighboursKeepTheirs(page, '.path-symbols-legend > summary');
  }));

  await step('T2 packet sheet: close 44x44 to hit, 32 px circle; "Show raw bytes" >= 40' + tag, () => P(async (page) => {
    await openSheet(page);
    const a = await minHit(page, '#mobileSheetClose', 44, 44, { noScroll: true });
    const circle = await page.evaluate(() => {
      const b = document.getElementById('mobileSheetClose'); const cs = getComputedStyle(b);
      return { w: b.clientWidth, h: b.clientHeight, clip: cs.backgroundClip, sheet: b.parentElement.getBoundingClientRect().top, top: b.getBoundingClientRect().top };
    });
    assert(circle.w === 32 && circle.h === 32 && circle.clip === 'padding-box', 'the visible circle: ' + JSON.stringify(circle));
    assert(circle.top >= circle.sheet, 'close button sticks out of the sheet: ' + JSON.stringify(circle));
    assert(a.hit.top >= circle.sheet, 'touch area above the sheet');
    await page.evaluate(() => document.querySelector('.mobile-detail-sheet .detail-technical > summary').scrollIntoView({ block: 'center' }));
    await minHit(page, '.mobile-detail-sheet .detail-technical > summary', 40, 40);
  }));

  // Already on master: a 44 px ::before pad (--tap-target-min, <= 768 px)
  // that the walk, which measures boxes, does not see.
  await step('T3 Map: the map-controls gear is >= 44x44 to hit' + tag, () => P(async (page) => {
    await open(page, '#/map', '#mapControlsToggle');
    await minHit(page, '#mapControlsToggle', 44, 44, { noScroll: true });
  }));

  await step('T4 Customizer: the close button >= 44x44' + tag, () => P(async (page) => {
    await openCustomizer(page, true);
    await minHit(page, '.cust-close', 44, 44, { noScroll: true });
  }));

  await step('T5 Observers: Compare >= 44, "without position" >= 40, summary height kept' + tag, () => P(async (page) => {
    await open(page, '#/observers', '.obs-position-stat');
    await minHit(page, '.observers-page .page-header .btn-secondary[data-action="compare-observers"]', 44, 44);
    // Refresh sits beside "Compare selected", so the taller buttons do not push the list down.
    const tops = await page.evaluate(() => ['compare-selected', 'obs-refresh'].map((x) => {
      const r = document.querySelector('.observers-page .page-header [data-action="' + x + '"]').getBoundingClientRect();
      return r.top + r.height / 2;
    }));
    assert(Math.abs(tops[0] - tops[1]) < 2, 'Refresh is not on the line of Compare selected: ' + tops.join(' / '));
    await minHit(page, '.obs-position-stat', 40, 40);
    const rowH = await page.evaluate(() => { const a = document.querySelector('.obs-position-stat'); return a.parentElement.getBoundingClientRect().height; });
    // The summary's rows keep the text's height: 17 px links, 20 px gaps.
    assert(rowH < 110, 'obs-summary grew to ' + rowH);
    await open(page, '#/observers/' + encodeURIComponent(obsId), '#obsCompareWithPicker');
    const a = await minHit(page, '#obsCompareWithPicker', 40, 46);
    const days = await page.evaluate(() => document.getElementById('obsDaysSelect').getBoundingClientRect().height);
    const grp = await page.evaluate(() => document.querySelector('.compare-with-group').getBoundingClientRect().height);
    assert(Math.abs(grp - days) < 1, 'compare group ' + grp + ' px, time range ' + days + ' px ' + fmtHit(a));
  }));

  await step('T6 Analytics buttons >= 44: byte sizes, Prefix Tool, Perf' + tag, () => P(async (page) => {
    await open(page, '#/analytics?tab=collisions', '.hash-byte-btn');
    for (let i = 0; i < 3; i++) await minHit(page, '.hash-byte-btn', 44, 44, { nth: i });
    await open(page, '#/analytics?tab=prefix-tool', '#ptGenBtn');
    await minHit(page, '#ptCheckBtn', 44, 44);
    await minHit(page, '#ptGenBtn', 44, 44);
    await open(page, '#/perf', '#perfRefresh');
    await minHit(page, '#perfReset', 44, 44);
    await minHit(page, '#perfRefresh', 44, 44);
  }));

  for (const tab of ['topology', 'nodes', 'distance']) {
    await step('T6 Analytics ' + tab + ': a node link alone in its cell takes the whole cell' + tag, () => P(async (page) => {
      await open(page, '#/analytics?tab=' + tab, 'td > a.analytics-link');
      const r = await page.evaluate(() => {
        const out = { checked: 0, bad: [] };
        const links = Array.from(document.querySelectorAll('td > a.analytics-link')).filter((a) => a.getClientRects().length);
        // The cell pad would cover any other control in the cell: there is none.
        for (const a of document.querySelectorAll('.analytics-page td > a.analytics-link:only-of-type')) {
          if (a.parentElement.querySelectorAll('a, button, input, select, summary').length > 1) out.bad.push('another control in the cell of ' + a.textContent.trim().slice(0, 20));
        }
        for (const a of links.slice(0, 12)) {
          a.scrollIntoView({ block: 'center', inline: 'center' });
          const td = a.parentElement.getBoundingClientRect(), t = a.getBoundingClientRect();
          // A cell taller than the screen or off its side cannot be probed.
          if (td.left < 0 || td.right > innerWidth || td.top < 60 || td.bottom > innerHeight - 70) continue;
          out.checked++;
          const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === a || a.contains(h)); };
          // Chrome gives a tap on the "…" of a cut-off name, and a few px
          // before it, to the cell: probe the left half of a cut-off cell.
          // It is cut off where the cell's content ends, before the padding.
          const cut = t.right > td.right - parseFloat(getComputedStyle(a.parentElement).paddingRight) - 0.5;
          const cx = cut ? td.left + td.width / 4 : Math.min(t.left + t.width / 2, td.right - 6), cy = td.top + td.height / 2;
          const xr = cut ? td.left + td.width / 2 : td.right - 1.5;
          // Top to bottom of the cell, from its left edge, and not above or
          // below the cell.
          const ok = on(cx, td.top + 1.5) && on(cx, td.bottom - 1.5) && on(td.left + 1.5, cy) && on(xr, td.top + 1.5) && on(xr, td.bottom - 1.5) &&
            !on(cx, td.top - 2) && !on(cx, td.bottom + 2);
          if (!ok) out.bad.push(a.textContent.trim().slice(0, 20) + ' td ' + [td.left, td.top, td.right, td.bottom].map(Math.round));
        }
        return out;
      });
      assert(r.checked >= 3, 'only ' + r.checked + ' links could be probed');
      assert(!r.bad.length, 'links that do not take their cell: ' + r.bad.join('; '));
    }));
  }
}

// The tables of the changed pages: same row heights with a finger as with a
// mouse at the same size.
async function rowsUnchanged(browser, obsId) {
  const pages = [['Packets', '#/packets', '#pktBody tr[data-hash]'], ['Observers', '#/observers', '.obs-position-stat'],
    ['Observer detail', '#/observers/' + encodeURIComponent(obsId), '#obsCompareWithPicker'],
    ['Topology', '#/analytics?tab=topology', 'td > a.analytics-link'], ['Nodes', '#/analytics?tab=nodes', 'td > a.analytics-link'],
    ['Distance', '#/analytics?tab=distance', 'td > a.analytics-link'], ['Collisions', '#/analytics?tab=collisions', '.hash-byte-btn']];
  // Perf is left out: its tables are live server timings, a different set of
  // rows on every load.
  for (const [name, hash, ready] of pages) {
    await step('Rows: ' + name + ' tables keep their row heights on touch (375x560)', async () => {
      const got = {};
      for (const touch of [false, true]) {
        const s = await newPage(browser, PHONE, touch, 'light');
        try { await open(s.page, hash, ready); await s.page.waitForTimeout(500); got[touch] = await rowHeights(s.page); } finally { await s.ctx.close(); }
      }
      assert(got.true.length > 0, 'no rows');
      // Packets' virtual list draws the rows that fit, so compare the rows both have.
      const n = Math.min(got.true.length, got.false.length);
      const diff = [];
      for (let i = 0; i < n; i++) if (Math.abs(got.true[i] - got.false[i]) > 0.5) diff.push(i + ': ' + got.false[i] + ' -> ' + got.true[i]);
      assert(!diff.length, diff.length + ' rows changed height, e.g. ' + diff.slice(0, 5).join(', '));
    });
  }
}

// Desktop: the size on master, and the touch area is the control's own box.
const DESKTOP_SIZES = [
  ['#/map', '#mapControlsToggle', 36, 36],
  ['#/observers', '.observers-page .page-header .btn-secondary[data-action="compare-observers"]', null, 30],
  ['#/observers', '.obs-position-stat', null, 22],
  // One or two lines of text: that depends on the fonts of the machine.
  ['#/analytics?tab=collisions', '.hash-byte-btn', null, [24, 38]],
  ['#/analytics?tab=prefix-tool', '#ptCheckBtn', null, 27],
  ['#/analytics?tab=prefix-tool', '#ptGenBtn', null, 27],
  ['#/perf', '#perfRefresh', null, 35],
  ['#/packets', '.path-symbols-legend > summary', null, 15],
];
async function desktop(browser, theme, obsId) {
  const tag = ' (1280x800 ' + theme + ')';
  await step('Desktop keeps the master sizes and no pads' + tag, async () => {
    const s = await newPage(browser, DESKTOP, false, theme);
    try {
      const all = DESKTOP_SIZES.concat([['#/observers/' + encodeURIComponent(obsId), '#obsCompareWithPicker', null, 28]]);
      const bad = [];
      for (const [hash, sel, w, h] of all) {
        await open(s.page, hash, sel);
        const a = await measure(s.page, sel, {});
        if (!a || !a.hit) { bad.push(sel + ' ' + fmtHit(a)); continue; }
        if (!([].concat(h).some((x) => Math.abs(a.box.h - x) < 1.5) && (w === null || Math.abs(a.box.w - w) < 1.5))) bad.push(sel + ' is ' + fmtHit(a) + ', master ' + w + 'x' + [].concat(h).join(' or '));
        if (!(a.hit.h <= Math.ceil(a.box.h) + 1 && a.hit.w <= Math.ceil(a.box.w) + 1)) bad.push(sel + ' has a pad with a mouse ' + fmtHit(a));
      }
      assert(!bad.length, bad.join('\n      '));
      await open(s.page, '#/analytics?tab=topology', 'td > a.analytics-link');
      const a = await measure(s.page, 'td > a.analytics-link', {});
      assert(a.hit.h <= Math.ceil(a.box.h) + 1, 'a table link takes its whole cell with a mouse ' + fmtHit(a));
      await openCustomizer(s.page, false);
      const c = await measure(s.page, '.cust-close', { noScroll: true });
      assert(Math.round(c.box.h) === 29, '.cust-close ' + fmtHit(c));
      assert(!s.errors.length, s.errors.join('\n'));
    } finally { await s.ctx.close(); }
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  console.log('#1730 touch targets E2E against ' + BASE);
  try {
    const obsId = await firstObserver();
    for (const theme of ['light', 'dark']) await phone(browser, theme, obsId);
    await rowsUnchanged(browser, obsId);
    for (const theme of ['light', 'dark']) await desktop(browser, theme, obsId);
  } finally { await browser.close(); }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
