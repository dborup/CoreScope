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

// All exits here are measured. Ten have 160/day, nine have 180/day and one has 200/day.
async function measuredOnly(page, open, press, stored, requests) {
  const candidates = Array.from({ length: 20 }, (_, i) => ({
    ...rows[0], id: String(i + 1).padStart(64, '0'), name: i === 0 ? '<b>Measured</b>' : 'Measured ' + (i + 1),
    packetsLastHour: i < 10 ? 16 : 8,
    role_hint: i === 19 ? 'exitnode' : null,
    role_hint_basis: { ...rows[0].role_hint_basis, activeHours: 12, flagged: i === 19,
      sessionReqPerDay: i === 19 ? 200 : i < 10 ? 160 : 180, medianAnonGapSec: 10.5 },
  }));
  let outage = false;
  await page.route(/\/api\/config\/client(\?.*)?$/, async route => {
    if (outage) return route.abort();
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.exitNodeHint, { minActiveHours: 12, minSessionReqPerDay: 200, maxMedianAnonGapSec: 300 });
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
  await input.blur();
  await page.locator(hint).nth(19).waitFor({ state: 'attached' });
  await press(off('maxMedianAnonGapSec'));
  const saved = { [limit]: 160, maxMedianAnonGapSec: null };
  await page.locator(dot('maxMedianAnonGapSec')).waitFor({ state: 'attached' });
  assert.deepEqual(await stored(), saved);
  for (outage of [false, true, false]) {
    await page.reload();
    await ready();
    assert.deepEqual(await stored(), saved, 'choices survive a failed client config request');
    assert.equal(await page.locator(hint).count(), outage ? 1 : 20);
    assert.equal(await page.locator('[data-testid="obs-local-limits"]').count(), outage ? 0 : 1);
    if (outage) {
      assert.equal(await page.locator(hint).evaluate(el => el.closest('tr').dataset.observerId), candidates[19].id);
      await open();
      assert.match(await page.locator(section).textContent(), /could not load.*server/i);
      assert.equal(await page.locator(section + ' input').count(), 0);
      await press('.cust-close');
    }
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
    await input.blur();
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
  assert.match(await page.locator('[data-cv2-exit-preview]').textContent(), /0 observers/);
  assert.equal(await page.locator('[data-testid="obs-local-limits"]').count(), 1);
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
  await page.locator(field('maxMedianAnonGapSec')).blur();
  const gap = page.locator('[data-hint-row="medianAnonGapSec"]');
  await gap.locator('[data-hint-state="pass"]').waitFor();
  assert.match(await gap.textContent(), /10\.5 s.*≤ 10\.5 s/);
}

async function preview(browser, theme, touch) {
  const viewport = touch ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const tag = viewport.width + '-' + theme;
  const ctx = await browser.newContext({ viewport, locale: touch ? 'da-DK' : 'en-US', hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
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
    assert.deepEqual(await page.locator(section + ' [data-cv2-exit-hint]').evaluateAll(list => list.map(el => el.value)), ['1', '160', '20', '', '']);
    const sizes = await page.locator(section + ' [data-cv2-exit-hint], ' + section + ' label:has(input[type=checkbox]), ' + section + ' button').evaluateAll(list =>
      list.map(el => { const r = el.getBoundingClientRect(); return [r.left, r.right, r.height]; }));
    assert.equal(sizes.length, 15);
    assert.ok(sizes.every(([l, r, h]) => l >= 0 && r <= viewport.width && h >= 44), JSON.stringify(sizes));
    const input = page.locator(field(limit));
    await press(field(limit));
    const table = await page.locator('#obsTable').elementHandle();
    requests.length = 0;
    const hours = page.locator(field('minActiveHours'));
    await press(field('minActiveHours'));
    await hours.fill('');
    await hours.pressSequentially('25');
    // Wait beyond the write debounce. Neither the prefix nor the rejected input may stick.
    await page.waitForTimeout(400);
    assert.deepEqual(await stored(), undefined, 'typing 25 must not save 2 hours');
    await hours.blur();
    assert.equal(await hours.inputValue(), '20');
    assert.equal(await hours.getAttribute('aria-invalid'), 'true');
    const invalid = page.locator('#cv2-exit-minActiveHours-error');
    assert.match(await invalid.textContent(), /0.*24/);
    assert.ok(await invalid.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + 5, r.bottom - 2));
    }), 'the message is readable above the panel footer');
    await shot('invalid');
    assert.ok(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
    await hours.fill('20');
    await hours.blur();
    assert.equal(await invalid.textContent(), '');
    assert.equal(await hours.getAttribute('aria-invalid'), null);
    assert.equal(await page.locator('[data-testid="obs-local-limits"]').count(), 0);
    const previewCount = page.locator('[data-cv2-exit-preview]');
    assert.match(await previewCount.textContent(), /1 observer\b/);
    await input.fill('150,5');
    await input.press('Enter');
    await page.waitForFunction(() => window.SITE_CONFIG.exitNodeHint?.minSessionReqPerDay === 150.5);
    assert.deepEqual(await stored(), { [limit]: 150.5 });
    // #1459: Enter leaves the field, and the field shows the saved value.
    assert.equal(await input.evaluate(el => el === document.activeElement), false, 'Enter leaves the field');
    assert.equal(await input.inputValue(), '150.5');
    await input.fill('150,50');
    await input.press('Enter');
    assert.equal(await input.inputValue(), '150.5', 'the saved value replaces the typed text');
    // #1459: a pasted thousands separator is refused, not saved as 1.
    const logins = page.locator(field('minLoginsHeardByOthers'));
    const loginsError = page.locator('#cv2-exit-minLoginsHeardByOthers-error');
    const rateError = page.locator('#cv2-exit-' + limit + '-error');
    for (const [box, error, text, kept, message] of [
      [input, rateError, '1,000', '150.5', /without a thousands separator.*For a decimal/],
      [logins, loginsError, '1.000', '1', /^Type the number without a thousands separator, for example 1000\.$/],
      [logins, loginsError, '2,5', '1', /^Enter a whole number, 0 or more\.$/],
      [input, rateError, '-1', '150.5', /^Enter a number, 0 or more\.$/],
    ]) {
      await box.fill(text);
      await box.blur();
      assert.equal(await box.inputValue(), kept, text + ' keeps the last value');
      assert.match(await error.textContent(), message, text);
      assert.equal(await box.getAttribute('aria-invalid'), 'true');
    }
    // A field that starts Off keeps the message for what was typed: change and
    // blur both commit, and the second one sees the emptied field.
    const anon = page.locator(field('minAnonReqPerDay'));
    const anonError = page.locator('#cv2-exit-minAnonReqPerDay-error');
    await press(off('minAnonReqPerDay'));
    await press(field('minAnonReqPerDay'));
    await anon.pressSequentially('1,000');
    await anon.press('Enter');
    assert.equal(await anon.inputValue(), '');
    assert.match(await anonError.textContent(), /without a thousands separator.*Still off\.$/);
    await anon.focus();
    await page.keyboard.press('Tab');
    assert.match(await anonError.textContent(), /without a thousands separator/, 'leaving the field keeps the message');
    await press(off('minAnonReqPerDay'));
    assert.equal(await page.locator(off('minAnonReqPerDay')).isChecked(), true);
    assert.equal(await anonError.textContent(), '');
    if (!touch && theme === 'light') await shot('thousands');
    assert.deepEqual(await stored(), { [limit]: 150.5 }, 'nothing refused is saved');
    // The 145/day observer starts below the 100/day observer in the unflagged
    // group. Only the former crosses 130, so a badge-only update leaves a gap.
    await input.fill('130');
    await input.blur();
    await badges([ids[1], ids[2]]);
    assert.deepEqual(await page.locator('#obsTable tbody [data-testid="obs-cell-role"]').evaluateAll(
      cells => cells.map(cell => Number(cell.dataset.value))), [2, 1, 1, 0, 0, 0],
    'sort=role keeps measured exits together after a local threshold change');
    await input.fill('100');
    await page.waitForTimeout(400);
    assert.deepEqual(await stored(), { [limit]: 130 }, 'a valid edit is pending until commit');
    await input.blur();
    await badges(ids.slice(0, 3));
    assert.match(await previewCount.textContent(), /3 observers/);
    assert.equal(await previewCount.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }), true, 'the count is visible while the panel covers Observers');
    await input.fill('');
    await input.blur();
    await page.waitForTimeout(400);
    assert.equal(await input.inputValue(), '100', 'empty restores the last valid value');
    assert.deepEqual(await stored(), { [limit]: 100 }, 'empty is neither Off nor zero');
    assert.equal(await page.locator(off(limit)).isChecked(), false);
    await input.fill('100');
    await input.blur();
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
    await input.blur();
    await badges(ids.slice(0, 3));
    assert.deepEqual(requests, [], 'all API requests during preview, reset, off and back on');
    console.log(tag + ' preview: 1 → 2 → 3 → 1 → 3 → 1 → 3 measured, API requests ' + requests.length);
    await press('.cust-close');
    await page.locator(hint).first().scrollIntoViewIfNeeded();
    assert.match(await page.locator('[data-testid="obs-local-limits"]').textContent(), /limits set in this browser/i);
    await shot('badges');
    if (touch) {
      // #1459: the row panel covers the header's note, so it carries its own.
      await press('#obsTable tr[data-observer-id="' + ids[0] + '"] [data-testid="obs-cell-name"]');
      const panelNote = page.locator('[data-testid="obs-hint-detail"] [data-testid="obs-local-limits"]');
      await panelNote.waitFor();
      assert.equal(await panelNote.textContent(), 'Exit-node limits set in this browser');
      await page.waitForFunction(() => {
        const r = document.querySelector('[data-testid="obs-hint-detail"] [data-testid="obs-local-limits"]').getBoundingClientRect();
        const key = r.left + ',' + r.top;
        const same = window.__noteLast === key;
        window.__noteLast = key;
        return same;
      }, null, { polling: 150 });
      assert.ok(await panelNote.evaluate(el => {
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.left + 5, r.top + r.height / 2));
      }), 'the note is visible in the panel');
      await shot('panel-note');
      await page.evaluate(() => window.SlideOver.close());
      await page.waitForFunction(() => !window.SlideOver.isOpen());
    }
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
    // Queue an edit without letting the 300 ms callback race the file reader.
    await page.evaluate(() => {
      const schedule = window.setTimeout;
      try {
        window.setTimeout = (fn, delay, ...args) => {
          if (delay !== 300) return schedule(fn, delay, ...args);
          window.finishHintWrite = fn;
          return 0;
        };
        window._customizerV2.setOverride('exitNodeHint', 'minSessionReqPerDay', 199);
      } finally { window.setTimeout = schedule; }
    });
    await restore(exported);
    await badges(ids.slice(0, 3));
    await page.evaluate(() => window.finishHintWrite());
    assert.deepEqual(await stored(), { [limit]: 100 }, 'an import cancels any pending override');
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
    const median = page.locator(field('maxMedianAnonGapSec'));
    assert.equal(await median.inputValue(), '', 'enabling an unset cap must not impose zero');
    await page.waitForTimeout(400);
    assert.deepEqual(await stored(), { [limit]: 100 }, 'an unset cap remains off until a number is committed');
    assert.equal(await page.locator('#obsTable tbody tr').count(), 4);
    await press(off('maxMedianAnonGapSec'));
    assert.equal(await median.isDisabled(), true, 'Off can be restored while the draft is empty');
    assert.equal(await page.locator(off('maxMedianAnonGapSec')).isChecked(), true);
    await press(off('maxMedianAnonGapSec'));
    await press(field('maxMedianAnonGapSec'));
    await median.pressSequentially('10,5');
    await median.blur();
    await badges(ids.slice(1, 3)); // a missing median still fails
    assert.deepEqual(await stored(), { [limit]: 100, maxMedianAnonGapSec: 10.5 });
    assert.equal(await median.inputValue(), '10.5');
    assert.equal(await page.locator('#obsTable tbody tr').count(), 3);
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
      await input.blur();
      await page.locator('[data-testid="obs-role-stat"]').filter({ hasText: '1 defined, 3 measured' }).waitFor();
      await press('.cust-close');
    }
    // Track only listeners installed by this SPA navigation, including a leaked
    // callback that becomes inert after destroy and cannot be seen in the DOM.
    await page.evaluate(() => {
      const active = new Set();
      window.hintListenerCount = () => active.size;
      for (const method of ['addEventListener', 'removeEventListener']) {
        const original = window[method];
        window[method] = function (type, cb, ...rest) {
          if (type === 'exit-hint-changed') {
            if (method === 'addEventListener') active.add(cb);
            else active.delete(cb);
          }
          return original.call(this, type, cb, ...rest);
        };
      }
    });
    await page.goto(base + '/#/observers/' + ids[0] + '?section=exit-hint');
    const result = page.locator('[data-hint-row="sessionReqPerDay"]');
    await result.locator('[data-hint-state="pass"]').waitFor();
    assert.match(await result.textContent(), /≥ 100/);
    const detailNote = page.locator('[data-testid="obs-exit-hint"] [data-testid="obs-local-limits"]');
    assert.match(await detailNote.textContent(), /limits set in this browser/i);
    await open();
    // #1459: the count from the list must not outlive the list.
    assert.equal(await page.locator('[data-cv2-exit-preview]').textContent(), 'Open Observers to preview these limits.');
    await press(reset(limit));
    await result.locator('[data-hint-state="fail"]').waitFor();
    assert.match(await result.textContent(), /≥ 160/);
    assert.equal(await detailNote.count(), 0);
    await press('.cust-close');
    await shot('reset');
    assert.equal(await page.evaluate(() => window.hintListenerCount()), 1);
    await page.goto(base + '/#/observers');
    await badges([ids[2]]);
    assert.equal(await page.evaluate(() => window.hintListenerCount()), 1,
      'only the Observers list listener remains after detail destroy');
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
