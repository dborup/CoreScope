/**
 * #1247 M3 — the Exit node badge and the ?role=exitnode filter on the
 * Observers list, on its own Go server through the #1055 harness
 * (tests/e2e-1055-live.js): a migrated copy of the fixture seeded with
 * test-fixtures/seed-1247-observer-role.sql (a device that reports
 * "exitnode", one labelled by the default firmware rule, one on rule
 * firmware that withdrew its role, and a plain observer).
 *
 * At 1280x800 and 375x560 touch, light and dark:
 *   1. the badge "Exit node" shows only on the rows the API calls exit
 *      nodes, in the Name cell, with AA text on its fill;
 *   2. the summary's "N exit nodes" link filters the list to them and writes
 *      #/observers?role=exitnode; a reload keeps the filter; the Clear chip
 *      removes it;
 *   3. the deep link opened cold shows the filtered list;
 *   4. no sideways scroll on the page.
 * At 1280x800 light:
 *   5. after theme-changed, a customizer fill (--obs-exitnode) gets its text
 *      colour from roles.js syncTextColorVar (MCContrast, #1265): black on a
 *      light hex fill and on a CSS colour name;
 *   6. with the role filter on in a region without exit nodes, the summary
 *      row and its Clear chip stay above "No observers found.", and Clear
 *      brings the region's observers back (review nit 1);
 *   7. after leaving the page, theme-changed no longer re-derives the badge
 *      text: destroy() removed its listeners (review nit 4).
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1247-m3-observer-role-list-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const DEVICE = '1247e10000000000000000000000000000000000000000000000000000000001';
const RULE = '1247e20000000000000000000000000000000000000000000000000000000002';
const WITHDRAWN = '1247e30000000000000000000000000000000000000000000000000000000003';
const PLAIN = '1247e40000000000000000000000000000000000000000000000000000000004';
const SEED = 'test-fixtures/seed-1247-observer-role.sql';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

// Waits for the table, then reads the rows, the badges and the summary.
async function snapshot(page, mustShow) {
  await page.waitForSelector('#obsTable tbody tr[data-observer-id="' + mustShow + '"]', { timeout: 20000 });
  return page.evaluate(() => {
    const lum = c => {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c);
      const v = [m[1], m[2], m[3]].map(x => x / 255).map(s => (s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)));
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    };
    const rows = [...document.querySelectorAll('#obsTable tbody tr[data-observer-id]')];
    const badges = [...document.querySelectorAll('#obsTable .badge-exitnode')].map(b => {
      const cs = getComputedStyle(b);
      const l1 = lum(cs.backgroundColor), l2 = lum(cs.color);
      // Visible: not clipped by the Name cell (nowrap, ellipsis), and the
      // top element at its centre once its row is scrolled into view. The
      // row, not the badge: scrolling the badge would scroll the clipped
      // cell itself and bring a cut-off badge into view.
      const cell = b.closest('td');
      b.closest('tr').scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect(), td = cell.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        shown: cell.scrollLeft === 0 && r.width > 0 && r.height > 0 && r.left >= td.left - 0.5 && r.right <= td.right + 0.5 &&
          b.scrollWidth <= b.clientWidth + 1 && !!hit && b.contains(hit),
        rect: [Math.round(r.left), Math.round(r.right), Math.round(td.left), Math.round(td.right), b.scrollWidth, b.clientWidth, hit && hit.className],
        id: b.closest('tr').getAttribute('data-observer-id'),
        cell: b.closest('td').getAttribute('data-testid'),
        text: b.textContent,
        title: b.getAttribute('title'),
        bg: cs.backgroundColor,
        fg: cs.color,
        ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
      };
    });
    const stat = document.querySelector('[data-testid="obs-role-stat"]');
    return {
      ids: rows.map(r => r.getAttribute('data-observer-id')),
      badges,
      stat: stat && stat.textContent.trim(),
      clear: !!document.querySelector('[data-testid="obs-role-clear"]'),
      hash: location.hash,
      sideways: document.documentElement.scrollWidth > innerWidth + 1,
    };
  });
}

async function press(page, sel, touch) {
  const el = page.locator(sel);
  await el.scrollIntoViewIfNeeded();
  if (touch) await el.tap(); else await el.click();
}

async function listCase(page, base, exitIds, allIds, theme, phoneView) {
  const touch = phoneView;
  const tag = theme + (phoneView ? '-375' : '-1280');
  // 1. The badge only on exit nodes.
  await page.goto(base + '/#/observers');
  let s = await snapshot(page, PLAIN);
  assert.deepEqual(new Set(s.ids), new Set(allIds), 'every observer listed without the filter');
  assert.deepEqual(s.badges.map(b => b.id).sort(), [...exitIds].sort(), 'badges only on the exit nodes');
  for (const b of s.badges) {
    assert.equal(b.text, 'Exit node');
    assert.equal(b.cell, 'obs-cell-name', 'the badge sits in the Name cell');
    assert.ok(b.shown, b.id + ': the badge is visible and not cut off: ' + JSON.stringify(b.rect));
    assert.ok(b.ratio >= 4.5, b.id + ': badge text contrast ' + b.ratio.toFixed(2) + ' (' + b.fg + ' on ' + b.bg + ')');
  }
  assert.match(s.badges.find(b => b.id === DEVICE).title, /reported by the device/);
  assert.match(s.badges.find(b => b.id === RULE).title, /by firmware rule/);
  assert.equal(s.stat, exitIds.length + ' exit nodes');
  assert.ok(!s.clear, 'no Clear chip without the filter');
  assert.ok(!s.sideways, 'sideways scroll');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1247-m3-list-' + tag + '.png') });

  // 2. The link filters and writes the deep link.
  await press(page, '[data-testid="obs-role-stat"]', touch);
  await page.waitForFunction(() => /[?&]role=exitnode\b/.test(location.hash), null, { timeout: 5000 });
  s = await snapshot(page, DEVICE);
  assert.deepEqual(s.ids.slice().sort(), [...exitIds].sort(), 'the filter shows only exit nodes');
  assert.ok(s.clear, 'the Clear chip shows while the filter is on');
  assert.equal(s.stat, exitIds.length + ' exit nodes', 'the count stays while filtered');
  assert.ok(!s.sideways, 'sideways scroll (filtered)');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1247-m3-filtered-' + tag + '.png') });

  // A reload keeps it.
  await page.reload();
  s = await snapshot(page, DEVICE);
  assert.match(s.hash, /^#\/observers\?(.*&)?role=exitnode/);
  assert.deepEqual(s.ids.slice().sort(), [...exitIds].sort(), 'the reload keeps the filter');
  assert.ok(s.clear);

  // The Clear chip removes it.
  await press(page, '[data-testid="obs-role-clear"]', touch);
  await page.waitForFunction(() => !/role=/.test(location.hash), null, { timeout: 5000 });
  s = await snapshot(page, PLAIN);
  assert.deepEqual(new Set(s.ids), new Set(allIds), 'Clear shows every observer again');
  assert.ok(!s.clear);
  assert.equal(s.hash, '#/observers');

  // 3. The deep link, cold in a new page.
  const cold = await page.context().newPage();
  cold._errors = [];
  cold.on('pageerror', e => cold._errors.push(String(e)));
  await cold.goto(base + '/#/observers?role=exitnode');
  s = await snapshot(cold, RULE);
  assert.deepEqual(s.ids.slice().sort(), [...exitIds].sort(), 'the cold deep link is filtered');
  assert.ok(s.clear);
  assert.deepEqual(cold._errors, []);
  await cold.close();
  assert.deepEqual(page._errors, []);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1247-m3-'));
  console.log('\n=== #1247 M3 Observers list: Exit node badge and filter E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const list = (await (await fetch(srv.base + '/api/observers')).json()).observers;
    const allIds = list.map(o => o.id);
    const exitIds = list.filter(o => o.role === 'exitnode').map(o => o.id);
    await step('API: the seeded exit nodes are the only ones', async () => {
      assert.deepEqual(exitIds.slice().sort(), [DEVICE, RULE].sort());
      for (const id of [WITHDRAWN, PLAIN]) assert.ok(allIds.includes(id), id + ' listed');
    });
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        const size = phoneView ? '375x560 touch ' : '1280x800 ';
        await step(size + theme + ': badge on exit nodes only; filter, deep link, reload, Clear', async () => {
          const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
          try { await listCase(page, srv.base, exitIds, allIds, theme, phoneView); }
          finally { await page.context().close(); }
        });
      }
    }
    await step('1280x800 light: on theme-changed the badge text is re-derived from the fill through roles.js syncTextColorVar (hex and a CSS colour name)', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false);
      try {
        await page.goto(srv.base + '/#/observers');
        await snapshot(page, DEVICE);
        const read = fill => page.evaluate(f => {
          document.documentElement.style.setProperty('--obs-exitnode', f);
          window.dispatchEvent(new CustomEvent('theme-changed'));
          const b = document.querySelector('#obsTable .badge-exitnode');
          return { bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color };
        }, fill);
        let r = await read('#fde047');
        assert.equal(r.bg, 'rgb(253, 224, 71)');
        assert.equal(r.fg, 'rgb(0, 0, 0)', 'black text on the light fill');
        r = await read('yellow');
        assert.equal(r.bg, 'rgb(255, 255, 0)');
        assert.equal(r.fg, 'rgb(0, 0, 0)', 'black text on a CSS colour name (resolved through the probe)');
        r = await read('#0e7490');
        assert.equal(r.fg, 'rgb(255, 255, 255)', 'white text back on the default fill');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });

    // A region with observers but no exit node (the seed puts both in CPH).
    const exitRegions = new Set(list.filter(o => o.role === 'exitnode').map(o => o.iata));
    const counts = {};
    for (const o of list) if (o.iata && !exitRegions.has(o.iata)) counts[o.iata] = (counts[o.iata] || 0) + 1;
    const emptyRegion = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b))[0];
    for (const phoneView of [false, true]) {
      const size = phoneView ? '375x560 touch' : '1280x800';
      await step(size + ' light: role filter in a region without exit nodes keeps the summary and its Clear chip above the empty list', async () => {
        assert.ok(emptyRegion, 'the fixture has a region without exit nodes');
        const page = await newPage(browser, 'light', phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
        try {
          await page.context().addInitScript(r => localStorage.setItem('meshcore-region-filter', JSON.stringify([r])), emptyRegion);
          await page.goto(srv.base + '/#/observers?role=exitnode');
          await page.waitForFunction(() => /No observers found/.test((document.getElementById('obsContent') || {}).textContent || ''), null, { timeout: 20000 });
          const s = await page.evaluate(() => {
            const stat = document.querySelector('#obsContent [data-testid="obs-role-stat"]');
            return {
              stat: stat && stat.textContent.trim(),
              clear: !!document.querySelector('#obsContent [data-testid="obs-role-clear"]'),
              rows: document.querySelectorAll('#obsTable tbody tr[data-observer-id]').length,
            };
          });
          assert.equal(s.rows, 0, 'no rows');
          assert.equal(s.stat, '0 exit nodes', 'the summary stays, with the region count');
          assert.ok(s.clear, 'the Clear chip stays, so the user can leave the empty state');
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1247-m3-empty-' + (phoneView ? '375' : '1280') + '.png') });
          await press(page, '[data-testid="obs-role-clear"]', phoneView);
          await page.waitForFunction(() => !/role=/.test(location.hash), null, { timeout: 5000 });
          await page.waitForSelector('#obsTable tbody tr[data-observer-id]', { timeout: 20000 });
          const n = await page.locator('#obsTable tbody tr[data-observer-id]').count();
          assert.equal(n, counts[emptyRegion], 'Clear shows the region\'s observers');
          assert.deepEqual(page._errors, []);
        } finally { await page.context().close(); }
      });
    }

    await step('1280x800 light: after leaving the page, theme-changed no longer touches the badge text (destroy removed the listeners)', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false);
      try {
        await page.goto(srv.base + '/#/observers');
        await snapshot(page, DEVICE);
        const live = await page.evaluate(() => {
          document.documentElement.style.setProperty('--obs-exitnode', '#fde047');
          window.dispatchEvent(new CustomEvent('theme-changed'));
          return document.body.style.getPropertyValue('--obs-exitnode-text');
        });
        assert.equal(live, '#000000', 'the listener is live on the page');
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForFunction(() => !document.querySelector('.observers-page'), null, { timeout: 10000 });
        const after = await page.evaluate(() => {
          document.body.style.removeProperty('--obs-exitnode-text');
          document.documentElement.style.setProperty('--obs-exitnode', '#0e7490');
          ['theme-changed', 'theme-refresh', 'cb-preset-changed'].forEach(ev => window.dispatchEvent(new CustomEvent(ev)));
          return document.body.style.getPropertyValue('--obs-exitnode-text');
        });
        assert.equal(after, '', 'a left page must not keep re-deriving the badge text');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
