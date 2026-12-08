/**
 * #1183 M2 — the Observers list Score column, its breakdown, the help
 * topics and the #/observers?sort= deep link, on its own Go server through
 * the #1055 harness (tests/e2e-1055-live.js): a migrated copy of the
 * fixture seeded with test-fixtures/seed-1183-observer-score.sql.
 * /api/observers/clock-skew is stubbed with page.route (the fixture cannot
 * calibrate clocks).
 *
 * Hand-calculated scores (seed header; Reporting 30, Position 20, Packets
 * 20, Clock 20, Neighbour reports 10, Offline capped at 30):
 *   PERFECT 100 · STALE 65 (Stale −15, no position −20) · LAG 60 (packets
 *   lag −10, naive + 4000 s offset −20, neighbour reports stopped −10) ·
 *   NEVER 50 (no position −20, never a packet −20, 400 s offset −10) ·
 *   OFFLINE 30 (Offline −30, capped) · QUIET 100 (a neighbour report 30 h
 *   old is inside the 48 h default; under 24 h it would cost 10).
 *
 *   1. 1280x800, light and dark: the Score column right after Status; every
 *      seeded score, band and accessible name; every row's sort value
 *      equals its number; the bar follows the band variable (a changed
 *      --obs-score-warn reaches the bar); a click, Enter and Space open the
 *      breakdown without navigating; each deduction opens its help topic;
 *      Escape returns focus to the score; a hostile name stays text.
 *   2. Sorting: a header click writes ?sort=score&dir= with replaceState
 *      (no history entry); a cold ?sort=score&dir=asc wins over the stored
 *      sort without overwriting it; ?sort= alone is descending; an unknown
 *      key is ignored; it composes with ?position= and survives a refresh.
 *   3. 375x560 with touch, light and dark, cold start: real taps; the
 *      slide-over has a Score row after Status with the breakdown; a
 *      deduction (≥ 44 px) opens its help as a bottom sheet inside the
 *      screen; Escape closes the help only; no sideways scroll.
 *   4. 375x560 light and 360x640 dark with touch, the column revealed:
 *      every Score cell is hit 11.5 px above and below its centre (a 24 px
 *      band, WCAG 2.5.8), the rows are as high as with the plain box (the
 *      band takes no space), and a real tap 11.5 px below the centre
 *      opens the breakdown.
 *   5. axe (the CI ruleset) on the breakdown and a help topic, both sizes
 *      and themes.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1183-observer-score-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const PERFECT = '1183d10000000000000000000000000000000000000000000000000000000001';
const STALE = '1183d20000000000000000000000000000000000000000000000000000000002';
const LAG = '1183d30000000000000000000000000000000000000000000000000000000003';
const NEVER = '1183d40000000000000000000000000000000000000000000000000000000004';
const OFFLINE = '1183d50000000000000000000000000000000000000000000000000000000005';
const QUIET = '1183d60000000000000000000000000000000000000000000000000000000006';
const SEED = 'test-fixtures/seed-1183-observer-score.sql';
const SKEW = [
  { observerID: LAG, offsetSec: 4000, samples: 6 },
  { observerID: NEVER, offsetSec: 400, samples: 3 },
];
const WANT = {
  [PERFECT]: { score: 100, band: 'good', label: 'Score 100 %, no deductions', deds: [] },
  [STALE]: { score: 65, band: 'warn', label: 'Score 65 %, 2 deductions', deds: [['Position missing −20', 'position'], ['Stale status −15', 'reporting']] },
  [LAG]: { score: 60, band: 'warn', label: 'Score 60 %, 3 deductions', deds: [['Naive timestamps, Clock off by 67 min −20', 'clock'], ['Packets lag the status −10', 'packets'], ['Neighbour reports stopped −10', 'neighbors']] },
  [NEVER]: { score: 50, band: 'bad', label: 'Score 50 %, 3 deductions', deds: [['Position missing −20', 'position'], ['No packet ever −20', 'packets'], ['Clock off by 7 min −10', 'clock-offset']] },
  [OFFLINE]: { score: 30, band: 'bad', label: 'Score 30 %, capped while offline, 1 deduction', deds: [['Offline −30', 'reporting']] },
  [QUIET]: { score: 100, band: 'good', label: 'Score 100 %, no deductions', deds: [] },
};
const BD = 'dialog[data-testid="obs-score-breakdown"]';
const ANY_DLG = 'dialog.obs-pos-help';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch, init) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(([t, extra]) => {
    // Only on the first load of this context, so a reload keeps what the
    // page itself stored.
    if (sessionStorage.getItem('e2e1183')) return;
    sessionStorage.setItem('e2e1183', '1');
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    for (const k in (extra || {})) localStorage.setItem(k, extra[k]);
  }, [theme, init || null]);
  await context.route('**/api/observers/clock-skew*', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) }));
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1183-' + name + '.png') });
}

const rowSel = id => '#obsTable tbody tr[data-observer-id="' + id + '"]';
const scoreSel = id => rowSel(id) + ' [data-testid="obs-cell-score"] .obs-score';

async function tableReady(page) {
  await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-score"] .obs-score').length > 0, null, { timeout: 20000 });
}

// The plan's data-priority="2" hides the column at ≤ 1280 px
// (TableResponsive); a user reveals it with the "+N hidden" pill, and a
// re-render (the 30 s refresh) hides it again, so reveal before each use.
async function reveal(page) {
  const hidden = await page.$eval('#obsTable thead th[data-sort-key="score"]', t => t.classList.contains('col-hidden'));
  if (!hidden) return;
  await page.click('#obsTable .col-hidden-pill');
  await page.waitForFunction(() => !document.querySelector('#obsTable thead th[data-sort-key="score"]').classList.contains('col-hidden'), null, { timeout: 5000 });
}

async function scoreRows(page) {
  return page.$$eval('#obsTable tbody tr[data-observer-id]', trs => trs.map(tr => {
    const td = tr.querySelector('[data-testid="obs-cell-score"]');
    const s = td.querySelector('.obs-score');
    return { id: tr.getAttribute('data-observer-id'), value: td.getAttribute('data-value'), text: td.textContent.trim(), cls: s && s.className, label: s && s.getAttribute('aria-label') };
  }));
}

async function dialogOpen(page, sel) {
  await page.waitForSelector(sel + '[open]', { timeout: 5000 });
  return page.$eval(sel, d => ({ text: d.textContent, img: !!d.querySelector('img'), modal: d.matches(':modal'), topic: d.getAttribute('data-topic'), title: d.querySelector('h3').textContent }));
}

async function closedWithFocusOnScore(page, id) {
  await page.waitForFunction(sel => !document.querySelector(sel), ANY_DLG, { timeout: 5000 });
  const f = await page.evaluate(() => {
    const a = document.activeElement;
    return { action: a && a.getAttribute('data-action'), id: a && a.closest('tr') && a.closest('tr').getAttribute('data-observer-id') };
  });
  assert.deepEqual(f, { action: 'obs-score', id }, 'focus returned to the score');
}

async function breakdownOf(page) {
  return page.$$eval(BD + ' .obs-score-ded', bs => bs.map(b => [b.querySelector('.obs-score-ded-label').textContent, b.getAttribute('data-help')]));
}

async function desktop(page, base, api, theme) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  const th = await page.$$eval('#obsTable thead th', l => l.map(t => ({ t: t.textContent.trim(), vis: getComputedStyle(t).display !== 'none', key: t.getAttribute('data-sort-key'), type: t.getAttribute('data-type') })));
  assert.equal(th[0].key, 'status');
  assert.equal(th[1].key, 'score', 'Score right after Status');
  assert.equal(th[1].t, 'Score');
  assert.equal(th[1].type, 'numeric');
  const hid = await page.$eval('#obsTable thead th[data-sort-key="score"]', t => ({ hidden: t.classList.contains('col-hidden'), prio: t.getAttribute('data-priority'), pill: (document.querySelector('#obsTable .col-hidden-pill') || {}).textContent }));
  assert.deepEqual([hid.hidden, hid.prio], [true, '2'], 'priority 2: behind the pill at 1280 ' + JSON.stringify(hid));
  assert.ok(/^\+\d+ hidden$/.test(hid.pill || ''), 'the +N pill: ' + hid.pill);
  await reveal(page);

  const rows = await scoreRows(page);
  assert.equal(rows.length, api.length, 'one row per observer');
  for (const r of rows) {
    assert.ok(/^\d+$/.test(r.value), r.id + ' sort value ' + r.value);
    assert.equal(r.text, r.value + ' %', r.id + ': the number is the sort value');
  }
  const by = new Map(rows.map(r => [r.id, r]));
  for (const id of Object.keys(WANT)) {
    const r = by.get(id), w = WANT[id];
    assert.equal(r.value, String(w.score), id + ' score');
    assert.equal(r.cls, 'obs-score obs-score-' + w.band, id + ' band');
    assert.equal(r.label, w.label, id + ' name');
  }

  // The bar is the band variable: the computed bar colour equals the
  // theme's colour, and a changed variable reaches it (no hardcoded colour).
  const bar = await page.evaluate(([sel, warnSel]) => {
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    const colourOf = v => { probe.style.color = 'var(' + v + ')'; return getComputedStyle(probe).color; };
    const out = {
      good: colourOf('--obs-score-good'), warn: colourOf('--obs-score-warn'), bad: colourOf('--obs-score-bad'),
      green: colourOf('--status-green'), amber: colourOf('--status-amber'), red: colourOf('--status-red'),
      img: getComputedStyle(document.querySelector(warnSel)).backgroundImage,
      theme: document.documentElement.getAttribute('data-theme'),
    };
    document.documentElement.style.setProperty('--obs-score-warn', 'rgb(1, 2, 3)');
    out.changed = getComputedStyle(document.querySelector(warnSel)).backgroundImage;
    document.documentElement.style.removeProperty('--obs-score-warn');
    probe.remove();
    return out;
  }, [null, scoreSel(STALE)]);
  assert.equal(bar.theme, theme);
  assert.equal(bar.good, bar.green);
  assert.equal(bar.warn, bar.amber);
  assert.equal(bar.bad, bar.red);
  assert.ok(bar.img.includes(bar.warn), 'warn bar ' + bar.img + ' lacks ' + bar.warn);
  assert.ok(bar.changed.includes('rgb(1, 2, 3)'), 'the bar ignores --obs-score-warn: ' + bar.changed);
  await shot(page, 'observers-desktop-' + theme);

  // A click opens the breakdown; the row does not navigate.
  await reveal(page);
  await page.click(scoreSel(NEVER));
  const b = await dialogOpen(page, BD);
  assert.ok(b.modal, 'a modal dialog');
  assert.equal(b.title, 'Observer score');
  assert.equal(await page.evaluate(() => location.hash), '#/observers', 'the row navigated');
  assert.deepEqual(await breakdownOf(page), WANT[NEVER].deds);
  assert.ok(b.text.includes('Neighbour reports: not used — Opt-in, and not on every device'), 'n/a with its reason');
  assert.equal(b.img, false, 'markup parsed in the breakdown');
  await shot(page, 'breakdown-desktop-' + theme);
  await page.keyboard.press('Escape');
  await closedWithFocusOnScore(page, NEVER);

  // One sheet at a time, at once: in the same task as the click that opens
  // the help, the breakdown is already gone (a browser queues <dialog>'s
  // close event, so removal in that handler alone is too late; review F1).
  await reveal(page);
  await page.click(scoreSel(LAG));
  await dialogOpen(page, BD);
  assert.deepEqual(await page.$eval(BD + ' .obs-score-ded >> nth=0', b => {
    b.click();
    return [...document.querySelectorAll('dialog.obs-pos-help')].map(d => d.getAttribute('data-testid') + ':' + d.open);
  }), ['obs-help:true'], 'the breakdown leaves the DOM in the same task');
  await page.keyboard.press('Escape');
  await closedWithFocusOnScore(page, LAG);

  // Every deduction of every seeded row opens its own help topic; Escape
  // returns focus to that row's score.
  for (const id of [STALE, LAG, NEVER, OFFLINE]) {
    for (let i = 0; i < WANT[id].deds.length; i++) {
      await reveal(page);
      await page.click(scoreSel(id));
      await dialogOpen(page, BD);
      assert.deepEqual(await breakdownOf(page), WANT[id].deds, id);
      await page.click(BD + ' .obs-score-ded >> nth=' + i);
      const topic = WANT[id].deds[i][1];
      const sel = topic === 'position' ? 'dialog[data-testid="obs-position-help"]' : 'dialog[data-testid="obs-help"][data-topic="' + topic + '"]';
      const h = await dialogOpen(page, sel);
      assert.ok(h.modal);
      assert.equal(await page.$$eval(BD, l => l.length), 0, 'the breakdown is replaced by the help');
      assert.ok(h.text.includes('Full guide'), topic + ' guide link');
      assert.equal(h.img, false, topic + ': markup parsed');
      if (topic === 'position') assert.ok(h.text.includes('set lat'), 'the #1182 text');
      const guide = await page.$eval(sel + ' .obs-pos-help-links a', a => a.href);
      assert.ok(/owner-guide\.md#(score-|set-your-observers-position)/.test(guide), guide);
      if (id === LAG && i === 0) await shot(page, 'help-desktop-' + theme);
      await page.keyboard.press('Escape');
      await closedWithFocusOnScore(page, id);
    }
  }
  assert.equal(await page.evaluate(() => window.__xss1183 === 1), false);
  assert.ok((await page.$eval(rowSel(NEVER) + ' [data-testid="obs-cell-name"]', e => e.textContent)).includes('<img'), 'the name stays text');

  // Keyboard: Enter and Space on the focused score open the breakdown and
  // never reach the row's own Enter/Space navigation.
  for (const key of ['Enter', 'Space']) {
    await reveal(page);
    await page.focus(scoreSel(LAG));
    await page.keyboard.press(key);
    await dialogOpen(page, BD);
    assert.equal(await page.evaluate(() => location.hash), '#/observers', key + ' navigated');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.className), 'obs-pos-help-close', 'focus moves into the breakdown');
    await page.click(BD + ' .obs-pos-help-close');
    await closedWithFocusOnScore(page, LAG);
  }
  // A click elsewhere on the row still navigates.
  await page.click(rowSel(PERFECT) + ' [data-testid="obs-cell-name"]');
  await page.waitForFunction(id => location.hash === '#/observers/' + id, PERFECT, { timeout: 5000 });
  assert.deepEqual(page._errors, []);
}

async function sorting(page, base) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  const len0 = await page.evaluate(() => history.length);
  await reveal(page);
  await page.click('#obsTable thead th[data-sort-key="score"]');
  await page.waitForFunction(() => /sort=score/.test(location.hash), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => location.hash), '#/observers?sort=score&dir=desc');
  let vals = (await scoreRows(page)).map(r => Number(r.value));
  for (let i = 1; i < vals.length; i++) assert.ok(vals[i] <= vals[i - 1], 'not descending at ' + i);
  await reveal(page);
  await page.click('#obsTable thead th[data-sort-key="score"]');
  await page.waitForFunction(() => /dir=asc/.test(location.hash), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => location.hash), '#/observers?sort=score&dir=asc');
  assert.equal(await page.evaluate(() => history.length), len0, 'a header click added a history entry');
  vals = (await scoreRows(page)).map(r => Number(r.value));
  for (let i = 1; i < vals.length; i++) assert.ok(vals[i] >= vals[i - 1], 'not ascending at ' + i);
  // Another column writes its own key.
  await page.click('#obsTable thead th[data-sort-key="name"]');
  await page.waitForFunction(() => /sort=name/.test(location.hash), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => location.hash), '#/observers?sort=name&dir=asc');
  assert.deepEqual(page._errors, []);
}

async function deepLink(browser, base, api) {
  const stored = JSON.stringify({ column: 'name', direction: 'asc' });
  const sortOf = page => page.$eval('#obsTable thead th.sort-active', t => [t.getAttribute('data-sort-key'), t.getAttribute('aria-sort')]);
  const values = async page => (await scoreRows(page)).map(r => Number(r.value));
  // A cold load: the link wins over the stored sort and leaves it stored.
  for (const [hash, want] of [['?sort=score&dir=asc', 'ascending'], ['?sort=score', 'descending'], ['?sort=score&dir=sideways', 'descending']]) {
    const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, { 'meshcore-observers-sort': stored });
    try {
      await page.goto(base + '/#/observers' + hash);
      await tableReady(page);
      assert.deepEqual(await sortOf(page), ['score', want], hash);
      const v = await values(page);
      for (let i = 1; i < v.length; i++) assert.ok(want === 'ascending' ? v[i] >= v[i - 1] : v[i] <= v[i - 1], hash + ' order at ' + i);
      assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-observers-sort')), stored, hash + ' overwrote the stored sort');
      // Kept across a refresh (the table is rebuilt).
      await page.click('button.btn-icon[data-action="obs-refresh"]');
      await page.waitForTimeout(800);
      assert.deepEqual(await sortOf(page), ['score', want], hash + ' after a refresh');
      assert.deepEqual(page._errors, []);
    } finally { await page.context().close(); }
  }
  // An unknown key is ignored: the stored sort applies.
  let page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, { 'meshcore-observers-sort': stored });
  try {
    await page.goto(base + '/#/observers?sort=bogus&dir=asc');
    await tableReady(page);
    assert.deepEqual(await sortOf(page), ['name', 'ascending']);
  } finally { await page.context().close(); }
  // It composes with #1182's ?position=.
  page = await newPage(browser, 'light', { width: 1280, height: 800 });
  try {
    await page.goto(base + '/#/observers?position=none&sort=score&dir=asc');
    await tableReady(page);
    const rows = await scoreRows(page);
    const noneIds = api.filter(o => o.hasPosition !== true && !(o.positionSource === 'postnummer' && o.approxPostnummer)).map(o => o.id).sort();
    assert.deepEqual(rows.map(r => r.id).sort(), noneIds, 'the position filter');
    assert.ok(rows.some(r => r.id === NEVER) && rows.some(r => r.id === STALE));
    const v = rows.map(r => Number(r.value));
    for (let i = 1; i < v.length; i++) assert.ok(v[i] >= v[i - 1], 'ascending at ' + i);
    // A header click while ?position= is set keeps the filter in the hash
    // and on the table (review F7), without a history entry.
    const len0 = await page.evaluate(() => history.length);
    await reveal(page);
    await page.click('#obsTable thead th[data-sort-key="score"]');
    await page.waitForFunction(() => /dir=desc/.test(location.hash), null, { timeout: 5000 });
    const h = new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]);
    assert.deepEqual([h.get('position'), h.get('sort'), h.get('dir')], ['none', 'score', 'desc'], 'the header click kept ?position=');
    assert.equal(await page.evaluate(() => history.length), len0, 'a header click added a history entry');
    assert.deepEqual((await scoreRows(page)).map(r => r.id).sort(), noneIds, 'the position filter after a header click');
    await page.click('#obsTable thead th[data-sort-key="score"]');
    await page.waitForFunction(() => /dir=asc/.test(location.hash), null, { timeout: 5000 });
    // The Clear chip keeps the sort in the hash.
    await page.click('[data-testid="obs-position-clear"]');
    await page.waitForFunction(() => !/position=/.test(location.hash), null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => location.hash), '#/observers?sort=score&dir=asc');
    assert.deepEqual(await sortOf(page), ['score', 'ascending']);
    await shot(page, 'deep-link-asc');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function phone(page, base, theme) {
  await page.goto(base + '/#/observers');
  await page.waitForSelector('#obsTable tbody tr', { timeout: 20000 });
  const col = await page.$eval('#obsTable thead th[data-sort-key="score"]', t => ({ hidden: t.classList.contains('col-hidden') || getComputedStyle(t).display === 'none', pill: !!document.querySelector('#obsTable .col-hidden-pill') }));
  assert.ok(col.hidden ? col.pill : true, 'hidden without the +N pill: ' + JSON.stringify(col));

  await page.$eval(rowSel(NEVER), r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
  await tapWhenSettled(page, rowSel(NEVER) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  await page.waitForSelector('[data-testid="obs-score-detail"] .obs-score-ded', { timeout: 5000 });
  // Wait for the slide-in to finish before measuring.
  await page.waitForFunction(() => { const p = document.querySelector('.slide-over-panel'); const r = p && p.getBoundingClientRect(); return r && r.right <= innerWidth + 0.5; }, null, { timeout: 5000 });
  const row = await page.$eval('[data-testid="obs-score-detail"]', dd => ({
    dt: dd.previousElementSibling.textContent,
    afterStatus: dd.previousElementSibling.previousElementSibling.previousElementSibling.textContent,
    total: dd.querySelector('.obs-score-total').textContent,
    deds: [...dd.querySelectorAll('.obs-score-ded')].map(b => { const r = b.getBoundingClientRect(); return { t: b.querySelector('.obs-score-ded-label').textContent, h: r.height, right: r.right }; }),
    vw: innerWidth,
  }));
  assert.equal(row.dt, 'Score');
  assert.equal(row.afterStatus, 'Status', 'the Score row follows Status');
  assert.equal(row.total, '50 %');
  assert.deepEqual(row.deds.map(d => d.t), WANT[NEVER].deds.map(d => d[0]));
  for (const d of row.deds) {
    assert.ok(d.h >= 44, 'deduction under 44 px: ' + JSON.stringify(d));
    assert.ok(d.right <= row.vw + 1, 'deduction off screen: ' + JSON.stringify(d));
  }
  await shot(page, 'slideover-phone-' + theme);
  const ded = '[data-testid="obs-score-detail"] .obs-score-ded[data-help="clock-offset"]';
  await page.$eval(ded, b => b.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  await tapWhenSettled(page, ded, { minHeight: 40 });
  const sel = 'dialog[data-testid="obs-help"][data-topic="clock-offset"]';
  const h = await dialogOpen(page, sel);
  assert.equal(h.title, 'The clock is off from the mesh');
  await page.waitForTimeout(300);
  const box = await page.$eval(sel, d => { const r = d.getBoundingClientRect(); const c = d.querySelector('.obs-pos-help-close').getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, vw: innerWidth, vh: innerHeight, cw: c.width, ch: c.height, scroll: d.scrollHeight > d.clientHeight ? getComputedStyle(d).overflowY : 'fits' }; });
  assert.ok(box.l >= -0.5 && box.t >= -0.5 && box.r <= box.vw + 0.5 && box.b <= box.vh + 0.5, 'the sheet leaves the screen: ' + JSON.stringify(box));
  assert.ok(Math.abs(box.b - box.vh) <= 1, 'a bottom sheet: ' + JSON.stringify(box));
  assert.ok(box.cw >= 44 && box.ch >= 44, 'close under 44 px');
  assert.ok(box.scroll === 'fits' || box.scroll === 'auto', 'the sheet scrolls inside: ' + box.scroll);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'sideways scroll ' + overflow);
  await shot(page, 'help-phone-' + theme);
  await page.keyboard.press('Escape');
  await page.waitForFunction(s => !document.querySelector(s), sel, { timeout: 5000 });
  const f = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-help'));
  assert.equal(f, 'clock-offset', 'focus back on the deduction');
  assert.ok(await page.evaluate(() => window.SlideOver.isOpen()), 'Escape in the help closed the slide-over too');
  assert.equal(await page.evaluate(() => location.hash), '#/observers');
  await page.evaluate(() => window.SlideOver.close());
  assert.deepEqual(page._errors, []);
}

// WCAG 2.5.8 (owner decision on PR#1205): with the column revealed on a
// phone, every Score cell can be hit anywhere in a band at least 24 px high,
// centred on it, while the visible box keeps its natural height (21-22 px,
// depending on the font). The hit area is the span's ::after layer.
//   - Hit probes: elementFromPoint 11.5 px above and below each cell's
//     centre lands on that cell (its box alone does not reach there).
//   - Row pin (review F2): every row is as high as it is with the plain
//     pre-PR#1205 box (padding 1px 2px 6px, no margin, no min-height, no
//     hit layer) injected, so any change to the box that moves the rows
//     fails, whatever the font.
//   - A real tap 11.5 px below the Lag cell's centre opens its breakdown.
const HIT_REACH = 11.5;
const PLAIN_SCORE_BOX = '#obsTable .obs-score { padding: 1px 2px 6px !important; margin: 0 !important; min-height: 0 !important; height: auto !important; position: static !important; }'
  + ' #obsTable .obs-score::after { content: none !important; }';

async function phoneTapTarget(page, base) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await reveal(page);
  // A temporary margin under the table lets even the last row scroll to
  // mid-screen, clear of the fixed bottom nav; it is removed before the
  // row heights are read.
  const hits = await page.$$eval('#obsTable tbody [data-testid="obs-cell-score"] .obs-score', (ss, reach) => {
    const tbl = document.getElementById('obsTable');
    tbl.style.marginBottom = '100vh';
    try {
      return ss.map(s => {
        s.scrollIntoView({ block: 'center' });
        const r = s.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const on = y => { const t = document.elementFromPoint(cx, y); return !!(t && t.closest('.obs-score') === s); };
        return { id: s.closest('tr').getAttribute('data-observer-id'), w: r.width, h: r.height, centre: on(cy), up: on(cy - reach), down: on(cy + reach) };
      });
    } finally { tbl.style.marginBottom = ''; }
  }, HIT_REACH);
  assert.ok(hits.length >= Object.keys(WANT).length, 'score cells: ' + hits.length);
  for (const b of hits) assert.ok(b.centre && b.up && b.down && b.w >= 24, 'Score tap target under 24 px: ' + JSON.stringify(b));
  // F2: the hit area takes no space. Rows with the rule as shipped must
  // equal rows with the plain box.
  const rowHeights = () => page.$$eval('#obsTable tbody tr[data-observer-id]', trs => trs.map(tr => tr.getBoundingClientRect().height));
  const shipped = await rowHeights();
  const plain = await page.evaluate(async (css) => {
    const st = document.createElement('style');
    st.textContent = css;
    document.head.appendChild(st);
    const hs = Array.from(document.querySelectorAll('#obsTable tbody tr[data-observer-id]'), tr => tr.getBoundingClientRect().height);
    st.remove();
    return hs;
  }, PLAIN_SCORE_BOX);
  assert.deepEqual(shipped, plain, 'row heights with the Score column revealed differ from the plain box');
  // A real finger tap outside the visible box, inside the 24 px band.
  await page.$eval(scoreSel(LAG), s => s.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  const box = await page.$eval(scoreSel(LAG), s => { const r = s.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }; });
  assert.ok(box.h / 2 < HIT_REACH, 'the probe must lie outside the visible box: ' + JSON.stringify(box));
  await page.touchscreen.tap(box.x, box.y + HIT_REACH);
  await dialogOpen(page, BD);
  assert.deepEqual(await breakdownOf(page), WANT[LAG].deds);
  assert.deepEqual(page._errors, []);
}

async function axe(browser, base, theme, phoneView) {
  const { AxeBuilder } = require('@axe-core/playwright');
  const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
  const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
  const out = [];
  try {
    await page.goto(base + '/#/observers');
    await page.waitForSelector('#obsTable tbody tr', { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="obs-cell-score"] .obs-score').length > 0, null, { timeout: 20000 });
    // The phone hides the column; the sheets are the same elements.
    await page.evaluate(id => document.querySelector('#obsTable tbody tr[data-observer-id="' + id + '"] .obs-score').dispatchEvent(new MouseEvent('click', { bubbles: true })), LAG);
    await page.waitForSelector(BD + '[open]', { timeout: 5000 });
    await page.waitForTimeout(300);
    for (const sel of [BD, 'dialog[data-testid="obs-help"]']) {
      if (sel !== BD) {
        await page.evaluate(() => document.querySelector('dialog[data-testid="obs-score-breakdown"] .obs-score-ded[data-help="packets"]').click());
        await page.waitForSelector(sel + '[open]', { timeout: 5000 });
        await page.waitForTimeout(300);
      }
      const r = await new AxeBuilder({ page }).include(sel).withRules(phoneView ? RULES_MOBILE : RULES_DESKTOP).analyze();
      r.violations.forEach(x => out.push(sel + ' ' + x.id + ': ' + x.nodes.slice(0, 3).map(n => n.target.join(' ')).join(', ')));
    }
  } finally { await page.context().close(); }
  assert.deepEqual(out, []);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1183-'));
  console.log('\n=== #1183 M2 observer Score column E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const api = (await (await fetch(srv.base + '/api/observers')).json()).observers;
    await step('API: the seeded observers and the score config', async () => {
      const ids = new Set(api.map(o => o.id));
      for (const id of Object.keys(WANT)) assert.ok(ids.has(id), id);
      const cfg = await (await fetch(srv.base + '/api/config/client')).json();
      assert.deepEqual(cfg.observerScore.weights, { reporting: 30, position: 20, packets: 20, clock: 20, neighbors: 10 });
      assert.equal(cfg.observerScore.neighborsStaleHours, 48, 'the neighbour default (#1205 review r4 N2)');
    });
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': the column, scores, bands, breakdown, help topics, keyboard', async () => {
        const page = await newPage(browser, theme, { width: 1280, height: 800 });
        try { await desktop(page, srv.base, api, theme); }
        finally { await page.context().close(); }
      });
    }
    await step('sorting: a header click writes ?sort=&dir= without a history entry', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try { await sorting(page, srv.base); }
      finally { await page.context().close(); }
    });
    await step('deep link: cold ?sort=score wins over the stored sort, unknown keys ignored, composes with ?position=', () => deepLink(browser, srv.base, api));
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': the slide-over Score row and a bottom-sheet help topic', async () => {
        const page = await newPage(browser, theme, { width: 375, height: 560 }, true);
        try { await phone(page, srv.base, theme); }
        finally { await page.context().close(); }
      });
    }
    for (const vp of [{ width: 375, height: 560, theme: 'light' }, { width: 360, height: 640, theme: 'dark' }]) {
      await step(vp.width + 'x' + vp.height + ' touch ' + vp.theme + ': a 24 px hit band on every Score cell, rows unchanged, a tap at its edge opens it', async () => {
        const page = await newPage(browser, vp.theme, { width: vp.width, height: vp.height }, true);
        try { await phoneTapTarget(page, srv.base); }
        finally { await page.context().close(); }
      });
    }
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        await step('axe on the breakdown and a help topic, ' + (phoneView ? '375x560' : '1280x800') + ' ' + theme, () => axe(browser, srv.base, theme, phoneView));
      }
    }
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
