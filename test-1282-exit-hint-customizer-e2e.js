// #1282 M2. Local Go server, synthetic candidate traffic as in the M1b suite.
// BASE_URL=http://localhost:13581 node test-1282-exit-hint-customizer-e2e.js
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

const base = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname)) throw new Error('local server only');
const limit = 'minSessionReqPerDay';
const field = key => '[data-cv2-exit-hint="' + key + '"]';
const off = key => '[data-cv2-exit-off="' + key + '"]';
const reset = key => '[data-cv2-exit-reset="' + key + '"]';
const dot = key => '[data-reset-s="exitNodeHint"][data-reset-k="' + key + '"]';
const section = '[data-cv2-exit-hint-section]';
const hint = '[data-observer-role-hint="exitnode"]';
const ids = [1, 2, 3, 4, 5, 6].map(i => String(i).repeat(64));
const rows = [100, 145, 180, 90, 90, null].map((rate, i) => ({
  id: ids[i], name: 'Observer ' + (i + 1), last_seen: new Date().toISOString(),
  role: i === 3 ? 'exitnode' : null, role_source: i === 3 ? 'rule' : i === 4 ? 'device' : null,
  role_hint: i === 2 ? 'exitnode' : null,
  role_hint_basis: rate == null ? undefined : {
    nodeRole: 'companion', sessionReqPerDay: rate, activeHours: 20, loginsHeardByOthers: 2,
    anonReqPerDay: 1.5, medianAnonGapSec: i === 0 ? null : 10, sessionDestinations: 1,
    coverageHours: 120, daysPresent: 4, flagged: i === 2, suppressedBy: i === 3 ? 'rule' : i === 4 ? 'device' : null,
  },
}));

async function preview(browser, theme, touch) {
  const viewport = touch ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const tag = viewport.width + '-' + theme;
  const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  const errors = [], requests = [];
  try {
    await ctx.addInitScript(t => {
      localStorage.setItem('meshcore-theme', t);
      localStorage.setItem('meshcore-user-level', 'experienced');
      for (const k of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) {
        localStorage.setItem('meshcore-gesture-hints-' + k, 'seen');
      }
    }, theme);
    await ctx.route(u => u.origin !== new URL(base).origin, r => r.abort());
    await ctx.route(/\/api\/observers(\?.*)?$/, r => r.fulfill({ json: { observers: rows } }));
    await ctx.route('**/api/observers/' + ids[0], r => r.fulfill({ json: rows[0] }));
    const page = await ctx.newPage();
    page.setDefaultTimeout(7500);
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => {
      const url = new URL(r.url());
      if (url.pathname.startsWith('/api/')) requests.push(url.pathname);
    });
    page.on('dialog', d => d.accept());
    const press = async sel => touch ? page.locator(sel).tap() : page.locator(sel).click();
    const open = async () => {
      if (touch) {
        await press('[data-bottom-nav-tab="more"]');
        await press('[data-mpa-mirror="customizeToggle"]');
      } else await press('#customizeToggle');
      await press('.cust-tab[data-tab="display"]');
      await page.locator(section).waitFor();
    };
    const shot = async name => {
      if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, '1282-' + tag + '-' + name + '.png') });
    };
    const badges = async expected => {
      await page.waitForFunction(([selector, n]) => document.querySelectorAll(selector).length === n, [hint, expected.length]);
      const shown = await page.locator(hint).evaluateAll(els => els.map(el => el.closest('tr').dataset.observerId).sort());
      assert.deepEqual(shown, expected);
      assert.match(await page.locator('[data-testid="obs-role-stat"]').textContent(), new RegExp('1 defined, ' + expected.length + ' measured'));
    };
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}').exitNodeHint);
    await page.goto(base + '/#/observers?sort=role&dir=desc');
    await page.waitForFunction(() => window._customizerV2?.initDone);
    await badges([ids[2]]);
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    await open();
    assert.match(await page.locator(section).textContent(), /7 days.*companion/);
    assert.deepEqual(await page.locator(section + ' input[type=number]').evaluateAll(list => list.map(el => el.value)), ['1', '160', '20', '', '']);
    const sizes = await page.locator(section + ' input[type=number], ' + section + ' label:has(input[type=checkbox]), ' + section + ' button').evaluateAll(list =>
      list.map(el => { const r = el.getBoundingClientRect(); return [r.left, r.right, r.height]; }));
    assert.equal(sizes.length, 15);
    assert.ok(sizes.every(([l, r, h]) => l >= 0 && r <= viewport.width && h >= 44), JSON.stringify(sizes));
    const input = page.locator(field(limit));
    await press(field(limit));
    const table = await page.locator('#obsTable').elementHandle();
    requests.length = 0;
    await input.fill('100'); // preview while still focused
    await badges(ids.slice(0, 3));
    assert.ok(await input.evaluate(el => el === document.activeElement));
    assert.ok(await table.evaluate(el => el.isConnected), 'keeps the existing table');
    assert.equal(await page.locator('[data-role-rank="1"]').count(), 3);
    assert.deepEqual(await stored(), { [limit]: 100 });
    assert.equal(await page.locator(dot(limit)).count(), 1);
    await shot('preview');
    await press(reset(limit));
    await badges([ids[2]]);
    assert.equal(await stored(), undefined);
    assert.equal(await page.locator(dot(limit)).count(), 0);
    await press(off(limit));
    await badges(ids.slice(0, 3));
    assert.ok(await input.isDisabled());
    assert.deepEqual(await stored(), { [limit]: null });
    await press(off(limit));
    await badges([ids[2]]);
    assert.equal(await input.inputValue(), '160');
    await input.fill('100');
    await badges(ids.slice(0, 3));
    assert.deepEqual(requests, [], 'all API requests during preview, reset, off and back on');
    console.log(tag + ' preview: 1 → 3 → 1 → 3 → 1 → 3 measured, API requests ' + requests.length);
    await press('.cust-close');
    await page.locator(hint).first().scrollIntoViewIfNeeded();
    await shot('badges');
    await page.reload();
    await badges(ids.slice(0, 3));
    await open();
    assert.equal(await input.inputValue(), '100');
    assert.equal(await page.locator(dot(limit)).count(), 1);
    await press('.cust-tab[data-tab="export"]');
    const exported = JSON.parse(await page.locator('#cv2ExportJson').inputValue());
    assert.deepEqual(exported.exitNodeHint, { [limit]: 100 });
    await press('#cv2ResetAll');
    await badges([ids[2]]);
    const restore = file => page.locator('#cv2ImportInput').setInputFiles({
      name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)),
    });
    await restore(exported);
    await badges(ids.slice(0, 3));
    await restore({ distanceUnit: 'mi' });
    await badges([ids[2]]);
    assert.equal(await stored(), undefined);
    await restore(exported);
    await badges(ids.slice(0, 3));
    await press('.cust-close');
    await page.goto(base + '/#/observers?role=exitnode&sort=role&dir=desc');
    await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody tr').length === 4);
    await open();
    await press(off('maxMedianAnonGapSec'));
    await page.locator('[data-testid="obs-role-stat"]').filter({ hasText: '1 exit node' }).waitFor();
    assert.equal(await page.locator('#obsTable tbody tr').count(), 1);
    assert.deepEqual(await stored(), { [limit]: 100, maxMedianAnonGapSec: 0 });
    await page.locator(field('maxMedianAnonGapSec')).fill('10');
    await badges(ids.slice(1, 3)); // a missing median still fails
    await press(reset('maxMedianAnonGapSec'));
    await badges(ids.slice(0, 3));
    await press('.cust-close');
    if (!touch && theme === 'light') {
      // The region-wide count remains visible with no GPS rows.
      await page.goto(base + '/#/observers?position=gps');
      await page.getByText('No observers found.').waitFor();
      await open();
      await press(reset(limit));
      await page.locator('[data-testid="obs-role-stat"]').filter({ hasText: '1 defined, 1 measured' }).waitFor();
      await input.fill('100');
      await page.locator('[data-testid="obs-role-stat"]').filter({ hasText: '1 defined, 3 measured' }).waitFor();
      await press('.cust-close');
    }
    await page.goto(base + '/#/observers/' + ids[0] + '?section=exit-hint');
    const result = page.locator('[data-hint-row="sessionReqPerDay"]');
    await result.locator('[data-hint-state="pass"]').waitFor();
    assert.match(await result.textContent(), /≥ 100/);
    await open();
    await press(reset(limit));
    await result.locator('[data-hint-state="fail"]').waitFor();
    assert.match(await result.textContent(), /≥ 160/);
    await press('.cust-close');
    await shot('reset');
    if (!touch && theme === 'light') {
      // A server-side disable must win even after a local override was saved.
      await ctx.route(/\/api\/config\/client(\?.*)?$/, async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.exitNodeHint.enabled = false;
        await route.fulfill({ response, json });
      });
      await page.evaluate(() => localStorage.setItem('cs-theme-overrides', JSON.stringify({ exitNodeHint: { minSessionReqPerDay: null } })));
      await page.goto(base + '/?disabled=1#/observers');
      await page.waitForFunction(() => window._customizerV2?.initDone && document.querySelector('#obsTable'));
      await open();
      assert.match(await page.locator(section).textContent(), /disabled/);
      assert.equal(await page.locator(section + ' input').count(), 0);
      assert.equal(await page.locator(hint).count(), 0);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const touch of [false, true]) for (const theme of ['light', 'dark']) await preview(browser, theme, touch);
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
