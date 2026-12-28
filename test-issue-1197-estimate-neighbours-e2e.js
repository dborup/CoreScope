/**
 * #1197 M4 — the neighbours behind an estimated observer position in the ≈
 * help (its top 3 and "All N neighbours →") and on My Mesh ("Placed from A,
 * B, C and N more"), on its own Go server through the #1055 harness
 * (tests/e2e-1055-live.js): a migrated copy of the fixture seeded with
 * test-fixtures/seed-1197-placement-list.sql (1197c1, placed at 8000 Aarhus
 * C from three neighbours, the strongest with markup in its name) and
 * test-fixtures/seed-1197-estimate-neighbours.sql (1197e1, from five), both
 * with a stronger hidden-prefix and a blacklisted neighbour that are never
 * served.
 *
 *   1. API: approx-neighbors?ids=c1,e1&limit=3 gives 3 neighbours each,
 *      neighborCount 3 and 5, no hidden or blacklisted key.
 *   2. The Observers list makes exactly the requests it made before M4
 *      (LIST_REQUESTS, recorded on master): no approx-neighbors request
 *      until a help opens.
 *   3. 1280x800, light and dark: a click on the ≈ chip opens the help; ONE
 *      request (ids=<id>&limit=3); "Strongest neighbours: A, B, C" from the
 *      API, the markup kept as text; "All 3 neighbours →" opens the detail
 *      with its neighbour list open. Reopened within 60 s: no request.
 *   4. The help stays open, with its top 3, across the list's 30 s refresh
 *      (it lives on <body>, outside the table).
 *   5. Loading (a delayed answer), error (a 500: "Couldn’t load the
 *      neighbours.", retried on the next open) and withheld (the observer
 *      absent from the answer: no section, the count line stays).
 *   6. 375x560 with touch, light and dark, from a cold start by real taps:
 *      row → slide-over → ≈ chip → the bottom sheet; the top 3 inside the
 *      sheet and the screen, no sideways scroll in the page or the sheet,
 *      the link a 44 px target; a tap on it opens the detail list.
 *   7. My Mesh with both observers, 1280x800 and 375x560 touch, light and
 *      dark: ONE approx-neighbors request for both cards (limit 3); each
 *      card's "Placed from" row right after Position, "… and 2 more" for
 *      the five, the markup kept as text, no sideways scroll; the ≈ help on
 *      a card opens from that answer with no request. A withheld list
 *      leaves that card's row out.
 *   8. Privacy: the hidden-prefix and blacklisted neighbours are in no
 *      /api/* body and not on the page (list + help, My Mesh + help).
 *   9. axe (the CI ruleset) on the help with its top 3, desktop and phone.
 *  10. The detail page (review N1): its record carries the list, so the ≈
 *      help there makes no request; with the list withheld (approxNeighbors
 *      left out) it shows the withheld state, still with no request.
 *  11. My Mesh with a non-≈ observer (review N2): alone, no approx-neighbors
 *      request; beside 1197c1, only 1197c1 is in ids=.
 *  12. The neighbour beyond 30 km (1197e4, "E2E 1197 Faraway", plan §5) is
 *      dropped: not in 1197e1's served list, top 3 or "Placed from", and
 *      the privacy scan looks for it too.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1197-estimate-neighbours-e2e.js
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
const C1 = '1197c10000000000000000000000000000000000000000000000000000000001';
const E1 = '1197e10000000000000000000000000000000000000000000000000000000001';
const HIDDEN = { key: '1197d10000000000000000000000000000000000000000000000000000000001', name: 'HIDE1197 Secret' };
const BANNED = { key: '1197d20000000000000000000000000000000000000000000000000000000002', name: 'E2E 1197 Banned' };
// 1197e1's neighbour beyond 30 km of the anchor: dropped by the estimator.
const FAR = { key: '1197e40000000000000000000000000000000000000000000000000000000004', name: 'E2E 1197 Faraway' };
const SERVER_CONFIG = { hiddenNamePrefixes: ['HIDE1197'], nodeBlacklist: [BANNED.key] };
const SEEDS = ['test-fixtures/seed-1197-placement-list.sql', 'test-fixtures/seed-1197-estimate-neighbours.sql'];
const DLG = 'dialog[data-testid="obs-position-help"]';
const SEC = DLG + ' [data-testid="obs-help-neighbours"]';
const NB_PATH = '/api/observers/approx-neighbors';
// The Observers list's /api/* requests on a cold load, recorded on master
// before M4 (sorted). M4 must add none: the help loads on click only.
const LIST_REQUESTS = [
  '/api/account/config', '/api/config/cache', '/api/config/client', '/api/config/regions', '/api/config/regions',
  '/api/config/regions/groups', '/api/config/theme', '/api/health', '/api/healthz', '/api/mqtt/status', '/api/observers',
  '/api/observers/clock-skew', '/api/observers/metrics/summary?window=1h', '/api/stats',
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch, myNodes) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(([t, keys]) => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    if (keys) {
      localStorage.setItem('meshcore-user-level', 'experienced');
      localStorage.setItem('meshcore-my-nodes', JSON.stringify(keys.map(pubkey => ({ pubkey, name: 'Node ' + pubkey.slice(0, 6) }))));
    }
  }, [theme, myNodes || null]);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  page._api = [];
  page.on('request', r => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/')) page._api.push(u.pathname + u.search); });
  return page;
}
const nbCalls = page => page._api.filter(u => u.startsWith(NB_PATH));
const vp = phone => (phone ? { width: 375, height: 560 } : { width: 1280, height: 800 });

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1197-m4-' + name + '.png') });
}

const rowSel = id => '#obsTable tbody tr[data-observer-id="' + id + '"]';
async function tableReady(page) {
  await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-position"][data-position]').length > 0, null, { timeout: 20000 });
}
async function sectionState(page, state) {
  await page.waitForSelector(DLG + '[open]', { timeout: 5000 });
  await page.waitForFunction(([sel, s]) => { const e = document.querySelector(sel); return e && e.getAttribute('data-state') === s; }, [SEC, state], { timeout: 8000 });
}
async function readSection(page) {
  return page.$eval(SEC, s => {
    const n = s.querySelector('[data-testid="obs-help-neighbour-names"]');
    const a = s.querySelector('a.obs-pos-help-all');
    return {
      state: s.getAttribute('data-state'), busy: s.getAttribute('aria-busy'), visible: s.checkVisibility(), text: s.textContent,
      names: n ? n.textContent : null, href: a ? a.getAttribute('href') : null, link: a ? a.textContent : null,
      img: !!s.closest('dialog').querySelector('img'), xss: window.__xss1197 === 1,
    };
  });
}
async function closeHelp(page) {
  await page.keyboard.press('Escape');
  await page.waitForFunction(sel => !document.querySelector(sel), DLG, { timeout: 5000 });
}
function topNames(set) { return set.neighbors.slice(0, 3).map(n => n.name); }
async function noSideways(page, what) {
  const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(o <= 1, what + ': sideways scroll ' + o);
}

async function listRequests(page, base) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await page.waitForTimeout(2500);
  const got = page._api.slice().sort();
  console.log('    list requests: ' + JSON.stringify(got));
  assert.equal(nbCalls(page).length, 0, 'an approx-neighbors request without a click');
  assert.deepEqual(got, LIST_REQUESTS, 'the list page requests changed');
  assert.deepEqual(page._errors, []);
}

async function desktopHelp(page, base, sets, theme) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await page.click(rowSel(C1) + ' .obs-position-approx-btn');
  await sectionState(page, 'ready');
  const s = await readSection(page);
  assert.equal(s.names, 'Strongest neighbours: ' + topNames(sets[C1]).join(', '));
  assert.ok(s.names.includes('<img src=x'), 'the markup is kept as text: ' + s.names);
  assert.deepEqual([s.img, s.xss], [false, false], 'markup in a neighbour name was parsed');
  assert.equal(s.href, '#/observers/' + C1 + '?section=obs-placement');
  assert.equal(s.link, 'All 3 neighbours →');
  assert.ok(s.visible && s.busy === 'false', JSON.stringify(s));
  assert.deepEqual(nbCalls(page), [NB_PATH + '?ids=' + C1 + '&limit=3'], 'one request, limit 3');
  await shot(page, 'help-desktop-' + theme);
  // Reopened within 60 s: drawn from the cache, no request.
  await closeHelp(page);
  await page.click(rowSel(C1) + ' .obs-position-approx-btn');
  await page.waitForSelector(DLG + '[open]', { timeout: 5000 });
  assert.equal(await page.$eval(SEC, e => e.getAttribute('data-state')), 'ready', 'no loading flash on a reopen');
  assert.equal(nbCalls(page).length, 1, 'a reopen within 60 s asked again');
  // The link opens the detail with its neighbour list open (#1197 M2).
  await page.click(SEC + ' a.obs-pos-help-all');
  await page.waitForFunction(id => location.hash === '#/observers/' + id + '?section=obs-placement', C1, { timeout: 5000 });
  await page.waitForSelector('details[data-testid="obs-placement"][open]', { timeout: 20000 });
  assert.equal(await page.locator(DLG).count(), 0, 'the help closed on navigation');
  assert.deepEqual(page._errors, []);
}

async function survivesRefresh(page, base, sets) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await page.click(rowSel(E1) + ' .obs-position-approx-btn');
  await sectionState(page, 'ready');
  await page.$eval(DLG, d => { d.dataset.mark = '1'; });
  await page.$eval(rowSel(E1), r => { r.dataset.stale = '1'; });
  const t0 = Date.now();
  // The list's own 30 s refresh (observers.js setInterval; /api/observers
  // comes from the client cache then): render() rewrites the table body, so
  // the marked row is replaced by a new one.
  await page.waitForFunction(sel => { const r = document.querySelector(sel); return r && !r.dataset.stale; }, rowSel(E1), { timeout: 40000 });
  await page.waitForTimeout(500);
  const after = await page.evaluate(sel => { const d = document.querySelector(sel); return d && { open: d.open, mark: d.dataset.mark, onBody: d.parentNode === document.body }; }, DLG);
  assert.deepEqual(after, { open: true, mark: '1', onBody: true }, 'the help after the refresh');
  const s = await readSection(page);
  assert.equal(s.state, 'ready');
  assert.equal(s.names, 'Strongest neighbours: ' + topNames(sets[E1]).join(', '));
  assert.equal(s.link, 'All 5 neighbours →');
  assert.ok(!s.names.includes(FAR.name), 'the neighbour beyond 30 km is in the top 3');
  assert.equal(nbCalls(page).length, 1, 'the refresh asked for neighbours');
  console.log('    the table re-rendered after ' + Math.round((Date.now() - t0) / 1000) + ' s; the help stayed open');
  assert.deepEqual(page._errors, []);
}

async function states(browser, base) {
  // Loading: the answer is held back 1.5 s.
  let page = await newPage(browser, 'light', vp(false));
  try {
    await page.route('**' + NB_PATH + '*', async route => { await new Promise(r => setTimeout(r, 1500)); await route.continue(); });
    await page.goto(base + '/#/observers');
    await tableReady(page);
    await page.click(rowSel(C1) + ' .obs-position-approx-btn');
    await sectionState(page, 'loading');
    const l = await readSection(page);
    assert.equal(l.text, 'Loading the neighbours…');
    assert.ok(l.visible && l.busy === 'true', JSON.stringify(l));
    await shot(page, 'help-loading');
    await sectionState(page, 'ready');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }

  // Error: a 500; the next open asks again.
  page = await newPage(browser, 'light', vp(false));
  try {
    let fail = true;
    await page.route('**' + NB_PATH + '*', route => (fail ? route.fulfill({ status: 500, body: 'boom' }) : route.continue()));
    await page.goto(base + '/#/observers');
    await tableReady(page);
    await page.click(rowSel(C1) + ' .obs-position-approx-btn');
    await sectionState(page, 'error');
    const e = await readSection(page);
    assert.equal(e.text, 'Couldn’t load the neighbours.');
    assert.ok(e.visible && e.busy === 'false', JSON.stringify(e));
    assert.ok((await page.$eval(DLG, d => d.textContent)).includes('This is an estimate from 3 neighbours'), 'the count line stays');
    await shot(page, 'help-error');
    await closeHelp(page);
    fail = false;
    await page.click(rowSel(C1) + ' .obs-position-approx-btn');
    await sectionState(page, 'ready');
    assert.equal(nbCalls(page).length, 2, 'an error is not cached');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }

  // Withheld: the observer is absent from the answer.
  page = await newPage(browser, 'light', vp(false));
  try {
    await page.route('**' + NB_PATH + '*', route => route.fulfill({ json: { observers: [] } }));
    await page.goto(base + '/#/observers');
    await tableReady(page);
    await page.click(rowSel(C1) + ' .obs-position-approx-btn');
    await sectionState(page, 'withheld');
    const w = await readSection(page);
    assert.deepEqual([w.visible, w.text], [false, ''], 'a withheld list shows nothing');
    assert.ok((await page.$eval(DLG, d => d.textContent)).includes('This is an estimate from 3 neighbours'), 'the count line stays');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function phoneHelp(page, base, sets, theme) {
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await page.$eval(rowSel(C1), r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
  await tapWhenSettled(page, rowSel(C1) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  const chip = '[data-testid="obs-position-detail"] .obs-position-approx-btn';
  await page.waitForSelector(chip, { timeout: 5000 });
  await tapWhenSettled(page, chip, { minHeight: 20 });
  await sectionState(page, 'ready');
  await page.waitForTimeout(300);
  const s = await readSection(page);
  assert.equal(s.names, 'Strongest neighbours: ' + topNames(sets[C1]).join(', '));
  assert.deepEqual([s.img, s.xss], [false, false]);
  const box = await page.evaluate(([dlg, sec]) => {
    const d = document.querySelector(dlg), r = d.getBoundingClientRect();
    const s = document.querySelector(sec).getBoundingClientRect();
    const a = document.querySelector(sec + ' a.obs-pos-help-all').getBoundingClientRect();
    return { d: [r.left, r.top, r.right, r.bottom], s: [s.left, s.top, s.right, s.bottom], a: [a.left, a.top, a.right, a.bottom, a.height], vw: innerWidth, vh: innerHeight, dScroll: d.scrollWidth - d.clientWidth };
  }, [DLG, SEC]);
  const [dl, dt, dr, db] = box.d;
  assert.ok(dl >= -0.5 && dr <= box.vw + 0.5 && Math.abs(db - box.vh) <= 1, 'a bottom sheet inside the screen: ' + JSON.stringify(box));
  const [sl, st, sr, sb] = box.s;
  assert.ok(sl >= dl && sr <= dr && st >= dt && sb <= box.vh, 'the top 3 fits in the sheet, on screen: ' + JSON.stringify(box));
  assert.ok(box.dScroll <= 1, 'the sheet scrolls sideways: ' + box.dScroll);
  assert.ok(box.a[4] >= 44, 'the link is a 44 px target: ' + JSON.stringify(box.a));
  await noSideways(page, 'phone help');
  assert.equal(nbCalls(page).length, 1);
  await shot(page, 'help-phone-' + theme);
  await tapWhenSettled(page, SEC + ' a.obs-pos-help-all', { minHeight: 44 });
  await page.waitForFunction(id => location.hash === '#/observers/' + id + '?section=obs-placement', C1, { timeout: 5000 });
  await page.waitForSelector('details[data-testid="obs-placement"][open]', { timeout: 20000 });
  assert.deepEqual(page._errors, []);
}

const CARD = id => '.my-node-card[data-key="' + id + '"]';
async function myMesh(page, base, sets, theme, phoneView) {
  await page.goto(base + '/#/home');
  await page.waitForFunction(sel => document.querySelectorAll(sel).length === 2, '.my-node-card .mnc-observer-placed:not([hidden])', { timeout: 20000 });
  if (phoneView) await openMyMeshCards(page);
  const calls = nbCalls(page);
  assert.equal(calls.length, 1, 'one request for both cards: ' + JSON.stringify(calls));
  const q = new URLSearchParams(calls[0].split('?')[1]);
  assert.deepEqual([q.get('ids').split(',').sort(), q.get('limit')], [[C1, E1].sort(), '3']);
  const rows = await page.$$eval('.my-node-card', cards => cards.map(c => {
    const r = c.querySelector('.mnc-observer-placed');
    const b = r.getBoundingClientRect(), cb = c.getBoundingClientRect();
    return { key: c.getAttribute('data-key'), text: r.textContent, label: r.querySelector('strong').textContent,
      afterPosition: r.previousElementSibling && r.previousElementSibling.classList.contains('mnc-observer-position'),
      inCard: b.left >= cb.left - 0.5 && b.right <= cb.right + 0.5 };
  }));
  const by = Object.fromEntries(rows.map(r => [r.key, r]));
  assert.equal(by[C1].text, 'Placed from ' + topNames(sets[C1]).join(', '));
  assert.equal(by[E1].text, 'Placed from ' + topNames(sets[E1]).join(', ') + ' and 2 more');
  assert.ok(!by[E1].text.includes(FAR.name), 'the neighbour beyond 30 km is in "Placed from"');
  assert.ok(rows.every(r => r.label === 'Placed from' && r.afterPosition && r.inCard), JSON.stringify(rows));
  assert.deepEqual(await page.evaluate(() => [window.__xss1197 === 1, !!document.querySelector('#myNodesGrid img')]), [false, false], 'markup parsed');
  await noSideways(page, 'My Mesh');
  await page.$eval(CARD(E1) + ' .mnc-observer-placed', e => e.scrollIntoView({ block: 'center' }));
  await shot(page, 'mymesh-' + (phoneView ? 'phone-' : 'desktop-') + theme);
  // The ≈ help on a card opens from My Mesh's answer: no request.
  const chip = CARD(C1) + ' .mnc-observer-position .obs-position-approx-btn';
  if (phoneView) await tapWhenSettled(page, chip, { minHeight: 20 }); else await page.click(chip);
  await page.waitForSelector(DLG + '[open]', { timeout: 5000 });
  assert.equal(await page.$eval(SEC, e => e.getAttribute('data-state')), 'ready', 'drawn at once from the cache');
  assert.equal(nbCalls(page).length, 1, 'the help asked again');
  assert.equal(await page.evaluate(() => location.hash), '#/home');
  await closeHelp(page);
  assert.deepEqual(page._errors, []);
}

async function myMeshWithheld(page, base) {
  // c1's list is withheld: the answer carries e1 only.
  await page.route('**' + NB_PATH + '*', async route => {
    const r = await route.fetch();
    const j = await r.json();
    j.observers = j.observers.filter(o => o.id.toLowerCase() !== C1);
    await route.fulfill({ response: r, json: j });
  });
  await page.goto(base + '/#/home');
  await page.waitForSelector(CARD(E1) + ' .mnc-observer-placed:not([hidden])', { timeout: 20000 });
  await page.waitForTimeout(300);
  const c1 = await page.$eval(CARD(C1), c => { const r = c.querySelector('.mnc-observer-placed'); return { hidden: r.hidden, visible: r.checkVisibility(), text: r.textContent }; });
  assert.deepEqual(c1, { hidden: true, visible: false, text: '' }, 'a withheld list leaves the row out');
  assert.deepEqual(page._errors, []);
}

async function privacy(browser, base) {
  const page = await newPage(browser, 'light', vp(false), false, [C1, E1]);
  try {
    const bodies = [];
    page.on('response', r => {
      if (!new URL(r.url()).pathname.startsWith('/api/')) return;
      bodies.push(r.text().then(t => ({ url: r.url(), t }), () => ({ url: r.url(), t: '' })));
    });
    const needles = [HIDDEN.key, HIDDEN.key.slice(0, 8), HIDDEN.name, BANNED.key, BANNED.key.slice(0, 8), BANNED.name,
      FAR.key, FAR.key.slice(0, 8), FAR.name];
    const pageHits = async where => {
      const html = await page.evaluate(() => document.documentElement.outerHTML + '\n' + document.body.innerText);
      return needles.filter(n => html.includes(n)).map(n => where + ': ' + n);
    };
    const hits = [];
    await page.goto(base + '/#/observers');
    await tableReady(page);
    for (const id of [C1, E1]) {
      await page.click(rowSel(id) + ' .obs-position-approx-btn');
      await sectionState(page, 'ready');
      hits.push(...await pageHits('list help ' + id.slice(0, 6)));
      await closeHelp(page);
    }
    await page.goto(base + '/#/home');
    await page.waitForFunction(() => document.querySelectorAll('.my-node-card .mnc-observer-placed:not([hidden])').length === 2, null, { timeout: 20000 });
    await page.click(CARD(E1) + ' .mnc-observer-position .obs-position-approx-btn');
    await sectionState(page, 'ready');
    hits.push(...await pageHits('My Mesh + help'));
    const all = await Promise.all(bodies);
    assert.ok(all.filter(b => b.url.includes(NB_PATH)).length >= 2, 'the approx-neighbors bodies were scanned');
    for (const b of all) for (const n of needles) if (b.t.includes(n)) hits.push(new URL(b.url).pathname + ': ' + n);
    assert.deepEqual(hits, [], 'hidden or blacklisted neighbour leaked');
    console.log('    scanned ' + all.length + ' /api/* bodies and 3 pages');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

// Review N1: the detail record is the help's data. It carries the list, or
// (withheld) leaves approxNeighbors out; either way no request.
const DETAIL_CHIP = '[data-testid="obs-detail-position"] .obs-position-approx-btn';
async function detailHelp(browser, base, sets, withheld) {
  const page = await newPage(browser, 'light', vp(false));
  try {
    let stripped = 0;
    if (withheld) {
      await page.route('**/api/observers/' + C1, async route => {
        const r = await route.fetch();
        const j = await r.json();
        assert.ok(Array.isArray(j.approxNeighbors), 'the detail record carries the list');
        delete j.approxNeighbors;
        delete j.approxSpreadKm;
        stripped++;
        await route.fulfill({ response: r, json: j });
      });
    }
    await page.goto(base + '/#/observers/' + C1);
    await page.waitForSelector(DETAIL_CHIP, { timeout: 20000 });
    assert.equal(!!(await page.$('details[data-testid="obs-placement"]')), !withheld, 'the placement list follows the record');
    await page.click(DETAIL_CHIP);
    await sectionState(page, withheld ? 'withheld' : 'ready');
    const s = await readSection(page);
    if (withheld) {
      assert.equal(stripped, 1, 'the detail record was served without its list');
      assert.deepEqual([s.visible, s.text], [false, ''], 'a withheld list shows nothing');
      assert.ok((await page.$eval(DLG, d => d.textContent)).includes('This is an estimate from 3 neighbours'), 'the count line stays');
    } else {
      assert.equal(s.names, 'Strongest neighbours: ' + topNames(sets[C1]).join(', '));
      assert.equal(s.link, 'All 3 neighbours →');
    }
    await page.waitForTimeout(1000);
    assert.deepEqual(nbCalls(page), [], 'the detail page asked for neighbours');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

// Review N2: a My Mesh observer card that is not ≈ is never asked for.
async function myMeshNotApprox(browser, base, other) {
  const ready = async (page, keys) => {
    await page.goto(base + '/#/home');
    await page.waitForFunction(ks => ks.every(k => document.querySelector('.my-node-card[data-key="' + k + '"] .mnc-observer-position')), keys, { timeout: 20000 });
  };
  let page = await newPage(browser, 'light', vp(false), false, [other.id]);
  try {
    await ready(page, [other.id]);
    await page.waitForTimeout(1500);
    assert.equal(await page.$$eval('.mnc-observer-placed', e => e.length), 0, 'a "Placed from" slot on a non-≈ card');
    assert.deepEqual(nbCalls(page), [], 'My Mesh asked for a non-≈ observer\'s neighbours');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
  page = await newPage(browser, 'light', vp(false), false, [other.id, C1]);
  try {
    await ready(page, [other.id, C1]);
    await page.waitForSelector(CARD(C1) + ' .mnc-observer-placed:not([hidden])', { timeout: 20000 });
    const calls = nbCalls(page);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    const q = new URLSearchParams(calls[0].split('?')[1]);
    assert.deepEqual([q.get('ids'), q.get('limit')], [C1, '3'], 'only the ≈ card is in ids=');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function axe(browser, base, theme, phoneView) {
  const { AxeBuilder } = require('@axe-core/playwright');
  const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
  const page = await newPage(browser, theme, vp(phoneView), phoneView);
  try {
    await page.goto(base + '/#/observers');
    await tableReady(page);
    await page.evaluate(id => {
      const btn = document.querySelector('#obsTable tbody tr[data-observer-id="' + id + '"] .obs-position-approx-btn');
      const o = { id, name: 'E2E 1197 Approx', hasPosition: false, positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 3, approxLat: 56.15, approxLon: 10.2 };
      window.ObserverPosition.openPositionHelp(btn, o);
    }, C1);
    await sectionState(page, 'ready');
    await page.waitForTimeout(300);
    const r = await new AxeBuilder({ page }).include(DLG).withRules(phoneView ? RULES_MOBILE : RULES_DESKTOP).analyze();
    const v = r.violations.map(x => x.id + ': ' + x.nodes.slice(0, 3).map(n => n.target.join(' ')).join(', '));
    assert.deepEqual(v, []);
  } finally { await page.context().close(); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1197-m4-'));
  console.log('\n=== #1197 M4 help top 3 and My Mesh line E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEEDS, SERVER_CONFIG);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const answer = await (await fetch(srv.base + NB_PATH + '?ids=' + C1 + ',' + E1 + '&limit=3')).json();
    const sets = Object.fromEntries((answer.observers || []).map(s => [s.id.toLowerCase(), s]));
    await step('API: approx-neighbors?ids=c1,e1&limit=3: three each, counts 3 and 5, nothing hidden', async () => {
      assert.ok(sets[C1] && sets[E1], JSON.stringify(answer));
      assert.deepEqual([sets[C1].neighbors.length, sets[C1].neighborCount], [3, 3]);
      assert.deepEqual([sets[E1].neighbors.length, sets[E1].neighborCount], [3, 5]);
      assert.deepEqual(topNames(sets[E1]).slice(1), ['E2E 1197 Middle', 'E2E 1197 Fourth']);
      const keys = [...sets[C1].neighbors, ...sets[E1].neighbors].map(n => n.pubkey);
      assert.ok(!keys.includes(HIDDEN.key) && !keys.includes(BANNED.key), 'hidden or blacklisted neighbour served');
    });
    await step('API: the neighbour beyond 30 km is dropped from 1197e1\'s full list (limit 20) and its count', async () => {
      const full = await (await fetch(srv.base + NB_PATH + '?ids=' + E1 + '&limit=20')).json();
      const e1 = (full.observers || [])[0];
      assert.ok(e1, JSON.stringify(full));
      assert.equal(e1.neighborCount, 5);
      assert.deepEqual(e1.neighbors.map(n => n.name).sort(),
        ['E2E 1197 Fifth', 'E2E 1197 Fourth', 'E2E 1197 Middle', topNames(sets[E1])[0], 'E2E 1197 Weak'].sort());
      assert.ok(!e1.neighbors.some(n => n.pubkey === FAR.key || n.name === FAR.name), 'the neighbour beyond 30 km was served');
      // The node itself is real and positioned: it is the 30 km rule that drops it.
      const node = await (await fetch(srv.base + '/api/nodes/' + FAR.key)).json();
      const nd = node.node || node;
      assert.ok(Number.isFinite(nd.lat) && Number.isFinite(nd.lon), 'the far neighbour has a position: ' + JSON.stringify(node).slice(0, 200));
    });
    await step('the Observers list makes exactly the requests it made before M4', async () => {
      const page = await newPage(browser, 'light', vp(false));
      try { await listRequests(page, srv.base); }
      finally { await page.context().close(); }
    });
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': the ≈ help asks once and shows the top 3; reopen from the cache; the link opens the list', async () => {
        const page = await newPage(browser, theme, vp(false));
        try { await desktopHelp(page, srv.base, sets, theme); }
        finally { await page.context().close(); }
      });
    }
    await step('1280x800: the help stays open with its top 3 across the list\'s 30 s refresh', async () => {
      const page = await newPage(browser, 'light', vp(false));
      try { await survivesRefresh(page, srv.base, sets); }
      finally { await page.context().close(); }
    });
    await step('1280x800: loading, error (retried on the next open) and withheld states', () => states(browser, srv.base));
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': real taps to the bottom sheet; the top 3 fits, no sideways scroll, 44 px link', async () => {
        const page = await newPage(browser, theme, vp(true), true);
        try { await phoneHelp(page, srv.base, sets, theme); }
        finally { await page.context().close(); }
      });
    }
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        await step((phoneView ? '375x560 touch ' : '1280x800 ') + theme + ': My Mesh "Placed from" rows from one request; the card\'s help from the cache', async () => {
          const page = await newPage(browser, theme, vp(phoneView), phoneView, [C1, E1]);
          try { await myMesh(page, srv.base, sets, theme, phoneView); }
          finally { await page.context().close(); }
        });
      }
    }
    await step('My Mesh: a withheld list leaves that card\'s row out', async () => {
      const page = await newPage(browser, 'light', vp(false), false, [C1, E1]);
      try { await myMeshWithheld(page, srv.base); }
      finally { await page.context().close(); }
    });
    await step('privacy: the hidden-prefix, blacklisted and beyond-30 km neighbours are in no /api/* body and not on the page', () => privacy(browser, srv.base));
    for (const withheld of [false, true]) {
      await step('detail page: the ≈ help makes no request' + (withheld ? ', with the list withheld' : ', its record carries the list'), () => detailHelp(browser, srv.base, sets, withheld));
    }
    await step('My Mesh: a non-≈ observer card makes no request, and is not in ids= beside a ≈ one', async () => {
      const list = await (await fetch(srv.base + '/api/observers')).json();
      const rows = Array.isArray(list) ? list : (list.observers || []);
      const other = rows.find(o => o && o.id && o.positionSource !== 'postnummer' && !o.id.toLowerCase().startsWith('1197'));
      assert.ok(other, 'a non-≈ observer in the fixture');
      console.log('    non-≈ observer: positionSource ' + JSON.stringify(other.positionSource || null) + ', hasPosition ' + !!other.hasPosition);
      await myMeshNotApprox(browser, srv.base, other);
    });
    for (const phoneView of [false, true]) {
      await step('axe on the help with its top 3, ' + (phoneView ? '375x560 dark' : '1280x800 light'), () => axe(browser, srv.base, phoneView ? 'dark' : 'light', phoneView));
    }
  } finally {
    await browser.close();
    await stop(srv.child);
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
