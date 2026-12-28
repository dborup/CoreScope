/**
 * #1182 — the observer Position column (GPS / ≈ postnummer / None), its
 * "how to set your position" help and the #/observers?position= deep link,
 * on its own Go server through the #1055 harness (tests/e2e-1055-live.js):
 * a migrated copy of the fixture seeded with
 * test-fixtures/seed-1182-observer-position.sql (a GPS observer, one whose
 * node row is 0,0 with markup in its name, one placed at 8000 Aarhus C and
 * one with only an IATA code).
 *
 * The expected counts come from /api/observers itself (hasPosition, and a
 * postnummer placement), so the fixture's own observers are covered too.
 *
 *   1. API: hasPosition on the list and the detail; the 0,0 row is false.
 *   2. 1280x800, light and dark: the Position column after Region, each
 *      row's state, the counts, the summary "N without position", the None
 *      colour equal to the computed --warning, the ≈ chip no longer in the
 *      Name cell. A click and Enter/Space on None open the help without
 *      navigating; Escape returns focus. Sorting puts None first.
 *   3. The deep link: ?position=none / gps / approx, garbage ignored, the
 *      region filter composed, the filter kept across a refresh, the summary
 *      link and Clear write the hash without a history entry.
 *   4. 375x560 with touch, light and dark, from a cold start: the column
 *      follows TableResponsive (hidden, "+N hidden"), a real tap on a row
 *      opens the slide-over with a Position row; a tap on None opens a
 *      bottom sheet inside the screen with a ≥ 44 px close button, and no
 *      sideways scroll.
 *   5. axe (the CI ruleset) on the help, desktop and phone, light and dark.
 *   6. (M3) The observer detail page, 1280x800 and 375x560 touch, light and
 *      dark: a Position card right after Region for the GPS, the 0,0 and the
 *      estimated observer (GPS / None / the chip with "Estimated from 2
 *      neighbours (no GPS)"), from the detail response alone; None opens the
 *      help without navigating, inside the screen on the phone.
 *   7. (M3) My Mesh on Home with the three observers as My Mesh nodes, the
 *      same sizes and themes: each card's "Observer reporting" section has a
 *      Position row with the right state; a tap on None opens the help and
 *      does not open the card's health panel; focus returns to the button.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1182-observer-position-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { openMyMeshCards } = require('./tests/e2e-my-mesh-card');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const GPS = '1182c10000000000000000000000000000000000000000000000000000000001';
const ZERO = '1182c20000000000000000000000000000000000000000000000000000000002';
const APPROX = '1182c30000000000000000000000000000000000000000000000000000000003';
const IATA = '1182c40000000000000000000000000000000000000000000000000000000004';
const SEED = 'test-fixtures/seed-1182-observer-position.sql';
const DLG = 'dialog[data-testid="obs-position-help"]';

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

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1182-' + name + '.png') });
}

// The client's rule, from the API: GPS only on hasPosition === true; an
// estimate needs a postnummer code.
function stateOf(o) {
  if (o.hasPosition === true) return 'gps';
  if (o.positionSource === 'postnummer' && o.approxPostnummer && o.approxPostnummer.code) return 'approx';
  return 'none';
}

const rowSel = id => '#obsTable tbody tr[data-observer-id="' + id + '"]';

async function tableReady(page) {
  await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-position"][data-position]').length > 0, null, { timeout: 20000 });
}

async function rowStates(page) {
  return page.$$eval('#obsTable tbody tr[data-observer-id]', trs => trs.map(tr => ({
    id: tr.getAttribute('data-observer-id'),
    iata: (tr.cells[2] && tr.cells[2].textContent.trim()) || '',
    state: tr.querySelector('[data-testid="obs-cell-position"]').getAttribute('data-position'),
    rank: tr.querySelector('[data-testid="obs-cell-position"]').getAttribute('data-value'),
  })));
}

async function helpOpen(page) {
  await page.waitForSelector(DLG + '[open]', { timeout: 5000 });
  return page.$eval(DLG, d => ({ text: d.textContent, img: !!d.querySelector('img'), modal: d.matches(':modal') }));
}

async function closedWithFocusOn(page, id) {
  await page.waitForFunction(sel => !document.querySelector(sel), DLG, { timeout: 5000 });
  const f = await page.evaluate(() => ({ id: document.activeElement && document.activeElement.getAttribute('data-observer-id'), cls: document.activeElement && document.activeElement.className }));
  assert.equal(f.id, id, 'focus returned to the button: ' + JSON.stringify(f));
}

async function desktop(page, base, api, theme) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  const th = await page.$$eval('#obsTable thead th', l => l.map(t => ({ t: t.textContent.trim(), vis: getComputedStyle(t).display !== 'none', key: t.getAttribute('data-sort-key') })));
  const iRegion = th.findIndex(t => t.key === 'region');
  assert.equal(th[iRegion + 1].key, 'position', 'Position sits right after Region');
  assert.equal(th[iRegion + 1].t, 'Position');
  assert.ok(th[iRegion + 1].vis, 'Position column hidden at 1280');

  const rows = await rowStates(page);
  assert.equal(rows.length, api.length, 'one row per observer');
  const byApi = new Map(api.map(o => [o.id, stateOf(o)]));
  for (const r of rows) {
    assert.equal(r.state, byApi.get(r.id), r.id + ': ' + r.state);
    assert.equal(r.rank, String({ none: 0, approx: 1, gps: 2 }[r.state]), r.id + ' sort value');
  }
  const want = { gps: 0, approx: 0, none: 0 };
  api.forEach(o => want[stateOf(o)]++);
  const got = { gps: 0, approx: 0, none: 0 };
  rows.forEach(r => got[r.state]++);
  assert.deepEqual(got, want);
  assert.ok(want.gps > 0 && want.approx > 0 && want.none > 0, 'all three states present: ' + JSON.stringify(want));
  assert.equal(byApi.get(GPS), 'gps');
  assert.equal(byApi.get(ZERO), 'none', 'the 0,0 row is None, not GPS');
  assert.equal(byApi.get(APPROX), 'approx');
  assert.equal(byApi.get(IATA), 'none', 'an IATA code is not a position');

  const cells = await page.evaluate(ids => ids.map(id => {
    const c = document.querySelector('#obsTable tbody tr[data-observer-id="' + id + '"] [data-testid="obs-cell-position"]');
    const btn = c.querySelector('button');
    // Review F1: the table cell is the lean form (no wrapper, no icon box,
    // no <svg>); "GPS" and "None" are the text, None keeps its colour.
    const before = el => el && getComputedStyle(el, '::before').content;
    return { text: c.innerText.trim(), button: btn && btn.getAttribute('aria-label'), lean: c.classList.contains('obs-position-lean') && !c.querySelector('.obs-position'), icon: [before(c), before(btn)].some(v => v && v !== 'none'), svg: !!c.querySelector('svg'), w: c.scrollWidth <= c.clientWidth + 1 };
  }), [GPS, ZERO, APPROX]);
  // #1221: a GPS observer in Denmark reads "<code> <town>" (no "GPS ·").
  const gpsApi = api.find(o => o.id === GPS);
  assert.ok(gpsApi.postnummer && gpsApi.postnummer.code, 'the Copenhagen GPS observer has no postnummer: ' + JSON.stringify(gpsApi.postnummer));
  assert.equal(cells[0].text, gpsApi.postnummer.code + ' ' + gpsApi.postnummer.name);
  assert.equal(cells[0].button, null, 'GPS is not a button');
  assert.equal(cells[1].text, 'None');
  assert.equal(cells[1].button, 'No position — how to set it');
  assert.ok(cells.every(c => c.lean && !c.icon && !c.svg), 'the lean table cell: ' + JSON.stringify(cells));
  assert.ok(cells[2].text.startsWith('≈ 8000 Aarhus C'), cells[2].text);
  assert.ok(cells[2].w, 'the ≈ chip is cut by its cell');
  // The chip moved here from the Name cell: shown once.
  assert.equal(await page.$$eval('#obsTable [data-testid="obs-cell-name"] .obs-approx-badge', l => l.length), 0, 'chip still in the Name cell');

  const stat = await page.$eval('[data-testid="obs-position-stat"]', a => ({ text: a.textContent.trim(), href: a.getAttribute('href') }));
  assert.equal(stat.text, want.none + ' without position');
  assert.equal(stat.href, '#/observers?position=none');

  // The None colour is the theme's --warning (no hardcoded colour).
  const colour = await page.evaluate(sel => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--warning)';
    document.body.appendChild(probe);
    const warning = getComputedStyle(probe).color;
    probe.remove();
    return { none: getComputedStyle(document.querySelector(sel)).color, warning, theme: document.documentElement.getAttribute('data-theme') };
  }, rowSel(ZERO) + ' .obs-position-none');
  assert.equal(colour.theme, theme);
  assert.equal(colour.none, colour.warning, 'None colour ' + colour.none + ' vs --warning ' + colour.warning);
  page._noneColour = colour.none;
  await shot(page, 'observers-desktop-' + theme);

  // A click on None opens the help; the row does not navigate.
  await page.click(rowSel(ZERO) + ' .obs-position-none');
  const h = await helpOpen(page);
  assert.ok(h.modal, 'the help is a modal dialog');
  assert.equal(await page.evaluate(() => location.hash), '#/observers', 'the row navigated');
  for (const s of ['set lat', 'set lon', 'decimal degrees', 'config.meshcore.io', 'advert', 'get advert.loc', 'set advert.loc prefs',
    'sharing your location in adverts', 'region, not a position', 'Full guide']) assert.ok(h.text.includes(s), 'help: ' + s);
  assert.ok(h.text.includes('E2E 1182 Zero <img src=x onerror="window.__xss1182=1">'), 'name shown as text');
  assert.equal(h.img, false, 'markup parsed in the help');
  assert.equal(await page.evaluate(() => window.__xss1182 === 1), false);
  const guide = await page.$eval(DLG + ' .obs-pos-help-links a', a => a.href);
  assert.ok(guide.endsWith('/docs/user-guide/owner-guide.md#set-your-observers-position'), guide);
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.className), 'obs-pos-help-close', 'focus moves into the help');
  await shot(page, 'help-desktop-' + theme);
  await page.keyboard.press('Escape');
  await closedWithFocusOn(page, ZERO);

  // Keyboard: Enter and Space on the focused None button open the help and
  // never reach the row's own Enter/Space navigation.
  for (const key of ['Enter', ' ']) {
    await page.focus(rowSel(ZERO) + ' .obs-position-none');
    await page.keyboard.press(key === ' ' ? 'Space' : key);
    await helpOpen(page);
    assert.equal(await page.evaluate(() => location.hash), '#/observers', key + ' navigated');
    await page.click(DLG + ' .obs-pos-help-close');
    await closedWithFocusOn(page, ZERO);
  }

  // The ≈ chip opens the same help with the estimate line.
  await page.click(rowSel(APPROX) + ' .obs-position-approx-btn');
  const ha = await helpOpen(page);
  assert.ok(ha.text.includes('This is an estimate from 2 neighbours; set a real position to replace it.'), ha.text);
  assert.equal(await page.evaluate(() => location.hash), '#/observers');
  await page.keyboard.press('Escape');
  await closedWithFocusOn(page, APPROX);

  // Sorting by Position: ascending puts None first.
  await page.evaluate(() => localStorage.removeItem('meshcore-observers-sort'));
  for (let i = 0; i < 3; i++) {
    await page.click('#obsTable thead th[data-sort-key="position"]');
    await page.waitForTimeout(100);
    if (await page.$eval('#obsTable thead th[data-sort-key="position"]', t => t.getAttribute('aria-sort')) === 'ascending') break;
  }
  assert.equal(await page.$eval('#obsTable thead th[data-sort-key="position"]', t => t.getAttribute('aria-sort')), 'ascending');
  const sorted = (await rowStates(page)).map(r => Number(r.rank));
  assert.equal(sorted[0], 0, 'None first');
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i] >= sorted[i - 1], 'not ascending at ' + i + ': ' + sorted.join(''));
  await page.evaluate(() => localStorage.removeItem('meshcore-observers-sort'));
  assert.deepEqual(page._errors, []);
}

async function deepLink(page, base, api) {
  const ids = async () => (await rowStates(page)).map(r => r.id).sort();
  const expect = (f) => api.filter(f).map(o => o.id).sort();
  const noneAll = api.filter(o => stateOf(o) === 'none').length;
  for (const state of ['none', 'gps', 'approx']) {
    await page.goto(base + '/#/observers?position=' + state);
    await tableReady(page);
    assert.deepEqual(await ids(), expect(o => stateOf(o) === state), '?position=' + state);
    // Review F2: the count is over every observer, not the filtered rows, so
    // it stays the same under ?position=gps and ?position=approx (not 0).
    assert.equal(await page.$eval('[data-testid="obs-position-stat"]', a => a.textContent.trim()), noneAll + ' without position', 'the count under ?position=' + state);
    const chip = await page.$eval('[data-testid="obs-position-clear"]', b => b.textContent.trim());
    assert.ok(chip.startsWith('Position: ' + { none: 'None', gps: 'GPS', approx: 'Estimated' }[state]), chip);
  }
  // Garbage is ignored: every observer, no Clear chip.
  await page.goto(base + '/#/observers?position=nowhere');
  await tableReady(page);
  assert.equal((await rowStates(page)).length, api.length);
  assert.equal(await page.$$eval('[data-testid="obs-position-clear"]', l => l.length), 0);

  // The filter survives a re-render (the refresh button re-fetches and
  // renders again), composed with the region filter.
  await page.goto(base + '/#/observers?region=CPH&position=none');
  await tableReady(page);
  const cphNone = expect(o => o.iata === 'CPH' && stateOf(o) === 'none');
  assert.ok(cphNone.includes(IATA) && cphNone.length >= 1, JSON.stringify(cphNone));
  assert.deepEqual(await ids(), cphNone, 'region CPH and None');
  // With a region on, the count is the region's None observers, under any
  // ?position= filter (review F2).
  for (const state of ['gps', 'approx']) {
    await page.goto(base + '/#/observers?region=CPH&position=' + state);
    await page.waitForFunction(l => { const c = document.querySelector('[data-testid="obs-position-clear"]'); return c && c.textContent.trim().startsWith('Position: ' + l); },
      { gps: 'GPS', approx: 'Estimated' }[state], { timeout: 10000 });
    assert.equal(await page.$eval('[data-testid="obs-position-stat"]', a => a.textContent.trim()), cphNone.length + ' without position', 'region CPH, ?position=' + state);
  }
  await page.goto(base + '/#/observers?region=CPH&position=none');
  await tableReady(page);
  await page.click('button.btn-icon[data-action="obs-refresh"]');
  await page.waitForTimeout(800);
  assert.deepEqual(await ids(), cphNone, 'after a refresh');

  // Clear and the summary link write the hash with replaceState: no new
  // history entry, no page re-init.
  const len0 = await page.evaluate(() => history.length);
  await page.click('[data-testid="obs-position-clear"]');
  await page.waitForFunction(() => !/position=/.test(location.hash), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => location.hash), '#/observers?region=CPH');
  assert.deepEqual(await ids(), expect(o => o.iata === 'CPH'));
  await page.click('[data-testid="obs-position-stat"]');
  await page.waitForFunction(() => /position=none/.test(location.hash), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => location.hash), '#/observers?region=CPH&position=none');
  assert.deepEqual(await ids(), cphNone);
  assert.equal(await page.evaluate(() => history.length), len0, 'a history entry was added');
  await shot(page, 'deep-link-none');
  assert.deepEqual(page._errors, []);
}

async function phone(page, base, api, theme) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  // The column follows TableResponsive: hidden at 375, counted in "+N hidden".
  const col = await page.$eval('#obsTable thead th[data-sort-key="position"]', t => ({ hidden: t.classList.contains('col-hidden'), pill: !!document.querySelector('#obsTable .col-hidden-pill') }));
  assert.ok(col.hidden && col.pill, JSON.stringify(col));
  const want = api.filter(o => stateOf(o) === 'none').length;
  const stat = await page.$eval('[data-testid="obs-position-stat"]', a => { const r = a.getBoundingClientRect(); return { text: a.textContent.trim(), vis: r.width > 0 && r.right <= innerWidth + 1 }; });
  assert.equal(stat.text, want + ' without position');
  assert.ok(stat.vis, 'the summary count is off screen');

  // A real tap on the row opens the slide-over with its Position row.
  await page.$eval(rowSel(ZERO), r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
  await tapWhenSettled(page, rowSel(ZERO) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  await page.waitForSelector('[data-testid="obs-position-detail"] .obs-position-none', { timeout: 5000 });
  const dt = await page.$eval('[data-testid="obs-position-detail"]', dd => dd.previousElementSibling.textContent);
  assert.equal(dt, 'Position');
  await tapWhenSettled(page, '[data-testid="obs-position-detail"] .obs-position-none', { minHeight: 20 });
  await helpOpen(page);
  await page.waitForTimeout(300);
  const box = await page.$eval(DLG, d => { const r = d.getBoundingClientRect(); const c = d.querySelector('.obs-pos-help-close').getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, vw: innerWidth, vh: innerHeight, cw: c.width, ch: c.height }; });
  assert.ok(box.l >= -0.5 && box.t >= -0.5 && box.r <= box.vw + 0.5 && box.b <= box.vh + 0.5, 'the sheet leaves the screen: ' + JSON.stringify(box));
  assert.ok(Math.abs(box.b - box.vh) <= 1, 'a bottom sheet: ' + JSON.stringify(box));
  assert.ok(box.cw >= 44 && box.ch >= 44, 'close button under 44 px: ' + JSON.stringify(box));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'sideways scroll ' + overflow);
  assert.equal(await page.evaluate(() => location.hash), '#/observers');
  await shot(page, 'help-phone-' + theme);
  await tapWhenSettled(page, DLG + ' .obs-pos-help-close', { minHeight: 20 });
  await closedWithFocusOn(page, ZERO);
  assert.ok(await page.evaluate(() => window.SlideOver.isOpen()), 'the slide-over stays open under the help');
  // Escape closes the help only, not the slide-over it was opened from
  // (SlideOver listens for Escape on the document; review finding).
  await page.focus('[data-testid="obs-position-detail"] .obs-position-none');
  await page.keyboard.press('Enter');
  await helpOpen(page);
  await page.keyboard.press('Escape');
  await closedWithFocusOn(page, ZERO);
  assert.ok(await page.evaluate(() => window.SlideOver.isOpen()), 'Escape in the help closed the slide-over too');
  await page.evaluate(() => window.SlideOver.close());

  // The estimate's Position row spells the neighbour count out for touch.
  await page.$eval(rowSel(APPROX), r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
  await tapWhenSettled(page, rowSel(APPROX) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  await page.waitForSelector('[data-testid="obs-position-detail"] .obs-approx-badge', { timeout: 5000 });
  const loc = await page.$eval('[data-testid="obs-position-detail"]', e => e.innerText);
  assert.ok(loc.includes('≈ 8000 Aarhus C') && loc.includes('Estimated from 2 neighbours (no GPS)'), loc);
  await shot(page, 'slideover-phone-' + theme);
  await page.evaluate(() => window.SlideOver.close());

  // A tap on the summary count filters to None.
  await page.$eval('[data-testid="obs-position-stat"]', a => a.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  await tapWhenSettled(page, '[data-testid="obs-position-stat"]', { minHeight: 12 });
  await page.waitForFunction(() => location.hash === '#/observers?position=none', null, { timeout: 5000 });
  const states = (await rowStates(page)).map(r => r.state);
  assert.equal(states.length, want);
  assert.ok(states.every(s => s === 'none'));
  assert.deepEqual(page._errors, []);
}

async function detailPage(page, base, theme, phoneView) {
  const card = '[data-testid="obs-detail-position"]';
  const read = () => page.$eval(card, c => ({
    label: c.querySelector('.stat-label').textContent,
    state: c.querySelector('.obs-position').getAttribute('data-position'),
    // Off the table the GPS and warning icons stay: a CSS mask on a ::before.
    icon: (el => { const b = el && getComputedStyle(el, '::before'); return !!b && b.content !== 'none' && /^url\(/.test(b.maskImage || b.webkitMaskImage || '') && parseFloat(b.width) > 0; })(c.querySelector('.obs-position-none, .obs-position-is-gps')),
    text: c.innerText,
    summary: (c.querySelector('details[data-testid="obs-placement"] > summary') || {}).textContent || null,
    countNote: !!c.querySelector('.obs-approx-note'),
    afterRegion: c.previousElementSibling && c.previousElementSibling.getAttribute('data-obs-card') === 'region',
    n: document.querySelectorAll('[data-testid="obs-detail-position"]').length,
  }));
  for (const [id, state] of [[GPS, 'gps'], [APPROX, 'approx'], [ZERO, 'none']]) {
    await page.goto(base + '/#/observers/' + id);
    await page.waitForSelector(card + ' .obs-position', { timeout: 20000 });
    const c = await read();
    assert.equal(c.label, 'Position');
    assert.equal(c.state, state, id + ': ' + JSON.stringify(c));
    if (state !== 'approx') assert.ok(c.icon, id + ': the ' + state + ' icon');
    assert.ok(c.afterRegion, 'the Position card sits right after Region');
    assert.equal(c.n, 1);
    // #1221: the town, from the detail response, without "GPS ·".
    if (state === 'gps') {
      const pn = (await (await fetch(base + '/api/observers/' + id)).json()).postnummer;
      assert.ok(pn && pn.code, id + ': no postnummer on the detail');
      assert.ok(c.text.includes(pn.code + ' ' + pn.name) && !c.text.includes('GPS ·'), c.text);
    }
    // #1197 M2: the neighbour list's summary ("Estimated from 2 neighbours ·
    // spread X km", the spread as served) replaces the "(no GPS)" note on
    // the detail page.
    if (state === 'approx') {
      const d = await (await fetch(base + '/api/observers/' + APPROX)).json();
      assert.equal(d.approxNeighborCount, 2);
      assert.ok(c.text.includes('≈ 8000 Aarhus C'), c.text);
      assert.equal(c.summary, 'Estimated from 2 neighbours · spread ' + Number(d.approxSpreadKm).toFixed(1) + ' km', c.text);
      assert.ok(!c.countNote && !c.text.includes('(no GPS)'), 'the old count note rendered: ' + c.text);
    }
    if (state === 'none') assert.ok(c.text.includes('None'), c.text);
    assert.ok(!/\d+\.\d{4,}/.test(c.text), 'coordinates in the Position card: ' + c.text);
  }
  // On the 0,0 observer's page: None opens the help, the page stays.
  const sel = card + ' .obs-position-none';
  await page.$eval(card, c => c.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  if (phoneView) await tapWhenSettled(page, sel, { minHeight: 20 }); else await page.click(sel);
  await helpOpen(page);
  assert.equal(await page.evaluate(() => location.hash), '#/observers/' + ZERO);
  const box = await page.$eval(DLG, d => { const r = d.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, vw: innerWidth, vh: innerHeight }; });
  assert.ok(box.l >= -0.5 && box.r <= box.vw + 0.5 && box.t >= -0.5 && box.b <= box.vh + 0.5, 'help off screen: ' + JSON.stringify(box));
  await shot(page, 'detail-help-' + (phoneView ? 'phone-' : 'desktop-') + theme);
  await page.keyboard.press('Escape');
  await closedWithFocusOn(page, ZERO);
  if (phoneView) {
    const fit = await page.$eval(card, e => ({ right: e.getBoundingClientRect().right, w: document.documentElement.clientWidth }));
    assert.ok(fit.right <= fit.w + 1, 'the Position card overflows the phone: ' + JSON.stringify(fit));
  }
  await shot(page, 'detail-' + (phoneView ? 'phone-' : 'desktop-') + theme);
  assert.deepEqual(page._errors, []);
}

async function myMesh(page, base, theme, phoneView) {
  await page.addInitScript(keys => {
    localStorage.setItem('meshcore-user-level', 'experienced');
    localStorage.setItem('meshcore-my-nodes', JSON.stringify(keys.map(pubkey => ({ pubkey, name: 'Node ' + pubkey.slice(0, 6) }))));
  }, [GPS, ZERO, APPROX]);
  await page.goto(base + '/#/home');
  await page.waitForFunction(() => document.querySelectorAll('.my-node-card .mnc-observer-position .obs-position').length === 3, null, { timeout: 20000 });
  if (phoneView) await openMyMeshCards(page);
  const rows = await page.$$eval('.my-node-card', cards => cards.map(c => {
    const row = c.querySelector('.mnc-observer-position');
    return { key: c.getAttribute('data-key'), label: row.querySelector('strong').textContent, state: row.querySelector('.obs-position').getAttribute('data-position'), section: !!row.closest('.mnc-observer-panel') };
  }));
  const by = Object.fromEntries(rows.map(r => [r.key, r]));
  assert.equal(by[GPS].state, 'gps');
  assert.equal(by[ZERO].state, 'none', 'the 0,0 observer is None on My Mesh');
  assert.equal(by[APPROX].state, 'approx');
  assert.ok(rows.every(r => r.label === 'Position' && r.section), JSON.stringify(rows));
  // My Mesh fetches /api/observers once for the grid, never per card.
  const sel = '.my-node-card[data-key="' + ZERO + '"] .mnc-observer-position .obs-position-none';
  await page.$eval(sel, b => b.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  await shot(page, 'mymesh-' + (phoneView ? 'phone-' : 'desktop-') + theme);
  if (phoneView) await tapWhenSettled(page, sel, { minHeight: 20 }); else await page.click(sel);
  await helpOpen(page);
  assert.equal(await page.evaluate(() => location.hash), '#/home');
  assert.equal(await page.evaluate(() => { const h = document.getElementById('homeHealth'); return !!h && h.classList.contains('visible'); }), false, 'the card opened its health panel');
  const box = await page.$eval(DLG, d => { const r = d.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, vw: innerWidth, vh: innerHeight }; });
  assert.ok(box.l >= -0.5 && box.r <= box.vw + 0.5 && box.t >= -0.5 && box.b <= box.vh + 0.5, 'help off screen: ' + JSON.stringify(box));
  await page.keyboard.press('Escape');
  await closedWithFocusOn(page, ZERO);
  // Enter on the focused button opens the help, not the card's health.
  await page.keyboard.press('Enter');
  await helpOpen(page);
  assert.equal(await page.evaluate(() => { const h = document.getElementById('homeHealth'); return !!h && h.classList.contains('visible'); }), false, 'Enter reached the card');
  await page.keyboard.press('Escape');
  await closedWithFocusOn(page, ZERO);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'sideways scroll ' + overflow);
  assert.deepEqual(page._errors, []);
}

async function axe(browser, base, theme, phoneView) {
  const { AxeBuilder } = require('@axe-core/playwright');
  const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
  const page = await newPage(browser, theme, phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await page.evaluate(id => {
    // The phone hides the column; the help is the same element either way.
    const btn = document.querySelector('#obsTable tbody tr[data-observer-id="' + id + '"] .obs-position-none');
    window.ObserverPosition.openPositionHelp(btn, { id, name: 'E2E 1182 Zero', hasPosition: false });
  }, ZERO);
  await helpOpen(page);
  await page.waitForTimeout(300);
  const r = await new AxeBuilder({ page }).include(DLG).withRules(phoneView ? RULES_MOBILE : RULES_DESKTOP).analyze();
  const v = r.violations.map(x => x.id + ': ' + x.nodes.slice(0, 3).map(n => n.target.join(' ')).join(', '));
  await page.context().close();
  assert.deepEqual(v, []);
}

// Every surface that shows the mask icons, under both OS schemes (forced
// colours follows the OS, not the app theme): a rule scoped to one surface
// must fail here (review r3 R1, mutant MUT-N1b).
const ICON = '.obs-position-none, .obs-position-is-gps';
async function forcedIcon(page, scope, what) {
  const r = await page.$eval(scope, (s, icon) => {
    const el = s.querySelector(icon);
    return { icon: el && getComputedStyle(el, '::before').backgroundColor, page: getComputedStyle(document.body).backgroundColor };
  }, ICON);
  assert.ok(r.icon, what + ': no icon');
  assert.notEqual(r.icon, r.page, what + ': the icon vanished in forced colours: ' + JSON.stringify(r));
}

async function forcedColors(browser, base, scheme) {
  const desk = await newPage(browser, 'light', { width: 1280, height: 800 });
  try {
    await desk.emulateMedia({ forcedColors: 'active', colorScheme: scheme });
    for (const id of [GPS, ZERO]) {
      await desk.goto(base + '/#/observers/' + id);
      await desk.waitForSelector('[data-testid="obs-detail-position"] .obs-position', { timeout: 20000 });
      await forcedIcon(desk, '[data-testid="obs-detail-position"]', 'detail ' + id);
    }
  } finally { await desk.context().close(); }

  const mesh = await newPage(browser, 'light', { width: 1280, height: 800 });
  try {
    await mesh.emulateMedia({ forcedColors: 'active', colorScheme: scheme });
    await mesh.addInitScript(keys => {
      localStorage.setItem('meshcore-user-level', 'experienced');
      localStorage.setItem('meshcore-my-nodes', JSON.stringify(keys.map(pubkey => ({ pubkey, name: 'Node ' + pubkey.slice(0, 6) }))));
    }, [GPS, ZERO]);
    await mesh.goto(base + '/#/home');
    await mesh.waitForFunction(() => document.querySelectorAll('.my-node-card .mnc-observer-position .obs-position').length === 2, null, { timeout: 20000 });
    for (const id of [GPS, ZERO]) await forcedIcon(mesh, '.my-node-card[data-key="' + id + '"] .mnc-observer-position', 'My Mesh ' + id);
  } finally { await mesh.context().close(); }

  const slide = await newPage(browser, 'light', { width: 375, height: 560 });
  try {
    await slide.emulateMedia({ forcedColors: 'active', colorScheme: scheme });
    await slide.goto(base + '/#/observers');
    await tableReady(slide);
    for (const id of [GPS, ZERO]) {
      await slide.$eval(rowSel(id), r => r.scrollIntoView({ block: 'center' }));
      await slide.click(rowSel(id) + ' [data-testid="obs-cell-name"]');
      await slide.waitForSelector('[data-testid="obs-position-detail"] .obs-position', { timeout: 5000 });
      await forcedIcon(slide, '[data-testid="obs-position-detail"]', 'slide-over ' + id);
      await slide.evaluate(() => window.SlideOver.close());
    }
    assert.deepEqual(slide._errors, []);
  } finally { await slide.context().close(); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1182-'));
  console.log('\n=== #1182 observer Position E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const api = (await (await fetch(srv.base + '/api/observers')).json()).observers;
    await step('API: hasPosition on the list and the detail; the 0,0 row is false', async () => {
      const by = new Map(api.map(o => [o.id, o]));
      assert.equal(by.get(GPS).hasPosition, true);
      assert.equal(by.get(ZERO).hasPosition, false);
      assert.equal(by.get(ZERO).lat, 0, 'the 0,0 row really is 0,0 in the list');
      assert.equal(by.get(APPROX).hasPosition, false);
      assert.equal(by.get(APPROX).positionSource, 'postnummer');
      assert.ok(api.every(o => typeof o.hasPosition === 'boolean'), 'hasPosition always sent');
      for (const [id, want] of [[GPS, true], [ZERO, false], [APPROX, false], [IATA, false]]) {
        const d = await (await fetch(srv.base + '/api/observers/' + id)).json();
        assert.equal(d.hasPosition, want, id);
        assert.equal(d.lat, null, 'the detail sends no lat');
      }
    });
    const colours = {};
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': the column, states, counts, colour, help, keyboard and sort', async () => {
        const page = await newPage(browser, theme, { width: 1280, height: 800 });
        try { await desktop(page, srv.base, api, theme); colours[theme] = page._noneColour; }
        finally { await page.context().close(); }
      });
    }
    await step('the None colour follows the theme (light differs from dark)', async () => {
      assert.ok(colours.light && colours.dark && colours.light !== colours.dark, JSON.stringify(colours));
    });
    await step('deep link: ?position=none/gps/approx, garbage ignored, region composed, kept on refresh, Clear and the summary link', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try { await deepLink(page, srv.base, api); }
      finally { await page.context().close(); }
    });
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': hidden column, slide-over Position row, bottom-sheet help, summary tap', async () => {
        const page = await newPage(browser, theme, { width: 375, height: 560 }, true);
        try { await phone(page, srv.base, api, theme); }
        finally { await page.context().close(); }
      });
    }
    for (const scheme of ['light', 'dark']) {
      await step('forced colours, ' + scheme + ' OS scheme: the mask icons stay visible on the detail page, My Mesh and the slide-over (review N1, r3 R1)', () => forcedColors(browser, srv.base, scheme));
    }
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        const size = phoneView ? '375x560 touch ' : '1280x800 ';
        const vp = phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 };
        await step(size + theme + ': the detail page Position card (GPS, ≈, None) and its help', async () => {
          const page = await newPage(browser, theme, vp, phoneView);
          try { await detailPage(page, srv.base, theme, phoneView); }
          finally { await page.context().close(); }
        });
        await step(size + theme + ': My Mesh Position rows, None opens the help, not the card', async () => {
          const page = await newPage(browser, theme, vp, phoneView);
          try { await myMesh(page, srv.base, theme, phoneView); }
          finally { await page.context().close(); }
        });
      }
    }
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        await step('axe on the help, ' + (phoneView ? '375x560' : '1280x800') + ' ' + theme, () => axe(browser, srv.base, theme, phoneView));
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
