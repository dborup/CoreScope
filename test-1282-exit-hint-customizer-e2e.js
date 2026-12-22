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

// All exits here are measured. Ten pass 160/day, another ten pass 180/day.
async function measuredOnly(page, open, press, stored, requests) {
  const candidates = Array.from({ length: 20 }, (_, i) => ({
    ...rows[0], id: String(i + 1).padStart(64, '0'), name: i === 0 ? '<b>Measured</b>' : 'Measured ' + (i + 1),
    packetsLastHour: i < 10 ? 16 : 8,
    role_hint_basis: { ...rows[0].role_hint_basis, sessionReqPerDay: i < 10 ? 160 : 180, medianAnonGapSec: 10.5 },
  }));
  let outage = false;
  await page.route(/\/api\/config\/client(\?.*)?$/, async route => {
    if (outage) return route.abort();
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.exitNodeHint, { minSessionReqPerDay: 200, maxMedianAnonGapSec: 300 });
    await route.fulfill({ response, json });
  });
  await page.route(/\/api\/observers(\?.*)?$/, r => r.fulfill({ json: { observers: candidates } }));
  await page.route('**/api/observers/' + candidates[0].id, r => r.fulfill({ json: candidates[0] }));
  await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  await page.goto(base + '/?measured=1#/observers');
  const ready = () => page.waitForFunction(() => window._customizerV2?.initDone && document.querySelectorAll('#obsTable tbody tr').length === 20);
  await ready();
  await open();
  const input = page.locator(field(limit));
  assert.equal(await input.inputValue(), '200');
  await input.fill('160');
  await page.locator(hint).nth(19).waitFor({ state: 'attached' });
  await press(off('maxMedianAnonGapSec'));
  const saved = { [limit]: 160, maxMedianAnonGapSec: null };
  await page.locator(dot('maxMedianAnonGapSec')).waitFor({ state: 'attached' });
  assert.deepEqual(await stored(), saved);
  for (outage of [false, true, false]) {
    await page.reload();
    await ready();
    assert.deepEqual(await stored(), saved, 'choices survive a failed client config request');
  }
  assert.equal(await page.locator(hint).count(), 20);
  await page.goto(base + '/#/observers?role=exitnode&sort=role&dir=desc');
  await ready();
  await page.locator('[data-testid="obs-role-clear"]').waitFor();
  const compare = page.locator('[data-action="compare-selected"]');
  const count = compare.locator('[data-role="compare-count"]');
  for (const i of [10, 11]) await press('input[data-compare-select][value="' + candidates[i].id + '"]');
  assert.equal(await count.textContent(), '2');
  assert.ok(await compare.isEnabled());
  const table = await page.locator('#obsTable').elementHandle();
  const original = await page.locator('#obsTable tbody tr').elementHandles();
  const retained = () => page.evaluate(els => els.filter(el => el.isConnected).length, original);
  await open();
  requests.length = 0;
  const setMin = async (value, n) => {
    await input.fill(String(value));
    await page.waitForFunction(([v, n]) => window.SITE_CONFIG.exitNodeHint?.minSessionReqPerDay === v &&
      document.querySelectorAll('#obsTable tbody tr').length === n, [value, n]);
  };
  await setMin(150, 20);
  await setMin(155, 20);
  const same = await retained();
  const width = () => original[10].evaluate(row => row.querySelector('[data-obs-rate]').style.width);
  assert.equal(await width(), '50%');
  await setMin(170, 10);
  const partial = await retained();
  assert.equal(await count.textContent(), '2');
  assert.equal(await width(), '100%', 'retained row scales against the visible maximum');
  await setMin(150, 20);
  assert.equal(await retained(), 10);
  assert.equal(await width(), '50%');
  assert.equal(await page.locator(hint).count(), 20);
  assert.deepEqual(await page.locator('#obsTable tbody tr').evaluateAll(els => els.map(el => el.dataset.observerId)), candidates.map(o => o.id));
  assert.match(await page.locator('[data-testid="obs-cell-name"]').first().textContent(), /^<b>Measured<\/b>/);
  await setMin(201, 0);
  await page.getByText('No observers found.').waitFor();
  assert.ok(await page.locator('[data-testid="obs-role-clear"]').isVisible());
  assert.equal(await page.locator('#obsTable').isVisible(), false);
  const empty = { count: await count.textContent(), disabled: await compare.isDisabled() };
  await setMin(150, 20);
  await page.getByText('No observers found.').waitFor({ state: 'hidden' });
  assert.deepEqual({ same, partial, empty, table: await table.evaluate(el => el.isConnected) },
    { same: 20, partial: 10, empty: { count: '0', disabled: true }, table: true });
  assert.equal(await count.textContent(), '0');
  assert.deepEqual(requests, [], 'filtered preview must use loaded observations');
  console.log('Config success → failure → success, retained rows ' + same + ' → ' + partial +
    ', empty Compare count ' + empty.count + ', API requests ' + requests.length);
  await press('.cust-close');
  await page.goto(base + '/#/observers/' + candidates[0].id + '?section=exit-hint');
  await page.locator('[data-hint-row="medianAnonGapSec"]').waitFor();
  await open();
  await press(off('maxMedianAnonGapSec'));
  await page.locator(field('maxMedianAnonGapSec')).fill('10.5');
  const gap = page.locator('[data-hint-row="medianAnonGapSec"]');
  await gap.locator('[data-hint-state="pass"]').waitFor();
  assert.match(await gap.textContent(), /10\.5 s.*≤ 10\.5 s/);
}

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
    if (theme === 'light') await measuredOnly(page, open, press, stored, requests);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const touch of [false, true]) for (const theme of ['light', 'dark']) await preview(browser, theme, touch);
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
