#!/usr/bin/env node
/**
 * E2E (#1340 M2): the neighbour list says honestly what a row is, and hides
 * weak rows behind a deep-linkable "Include N weak".
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of the e2e fixture through the #1055 harness (tests/e2e-1055-live.js).
 * The node pages are real; only /api/nodes/<pk>/neighbors of two fixture
 * nodes is answered in the browser with a fixed list in the server's own
 * shape (checked with curl against a local server), because the fixture's
 * scores decay with its age and would not give stable rows. A third step
 * reads a real, unstubbed list.
 *
 * Asserts, at 1280x800 and at 375x560 with touch:
 *   1. a cold node-page link hides the weak rows (ambiguous or unknown hops
 *      seen at most twice; owner decision on review F4): heading
 *      "Neighbors (4 of 7)", a note naming 1 ambiguous and 2 unknown hidden,
 *      "Include 3 weak"; a known node seen once stays visible;
 *   2. an ambiguous hop reads "ambiguous: 2 possible" and expands to its
 *      candidates, linked to their node pages; a hop with no match reads
 *      "unknown node" with its prefix; the confidence column is kept; on
 *      the phone no word in those cells breaks in the middle (review F1),
 *      and the summary and the toggle are at least 44 px tall (F8);
 *   3. the toggle shows all 7 and writes ?neighbors=all; a re-render
 *      (theme-refresh) and a WebSocket advert keep it; a cold link with
 *      ?neighbors=all opens with all rows; toggling back removes the param;
 *   4. sorting by Score still orders the visible rows;
 *   5. a list whose rows are all weak explains itself (no empty table);
 *   6. a real (unstubbed) list renders with no "(unknown)" left;
 *   7. desktop only: the side pane uses the same helper, its toggle writes
 *      ?neighbors=all next to node=, and a WebSocket advert (the list
 *      updates in place) keeps it; with 4 visible rows there is no #855
 *      expander; a pane with 7 visible and 2 weak rows draws 5 with
 *      "Show 2 more" (review F2, F6/M10), and after the re-renders its
 *      container has one click listener and a Map click navigates once
 *      (F6/M11);
 *   8. no page error, and no horizontal page overflow on the phone.
 *
 * Needs: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN; optional
 * CHROMIUM_PATH, E2E_PORT_BASE, E2E_FIXTURE_DB.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');
const { tapWhenSettled } = require('./tests/e2e-tap');

const PK = '5b9839e58ae312ecc8624a8f374cf57a1b5b631fb00ec0124c9ab9de2be9f229'; // PL@G 1W RAK Repeater
const PK_WEAK = 'ec3433bb3adf1acaee0ce117600b0ca473705486ec666137379a1e8cbb7e75f4'; // N6IJ Repeater
const PK_REAL = 'a3aeaa1af367e412b79c7154f42af6b3ed687555eddf5eba71ecaeea8fedd119';
const CAND_1 = '45968b2ef0766c448f9f2af59d796a0b3249dae9b3731c7bb379d2a992535373';
const CAND_2 = '61ad1f628d408f2c763b535faf28c05981469ad3ffb1c5031d1e742adc30e3f7';
const PK_PANE = '427394a78cb23d3935a3125895b242b2802a6cdcfa41b6fb60a32d9c68ab4d24'; // Fort Ord Repeater
const PK_MAP = '46d62de27d4c5194d7821fc5a34a45565dcc2537b300b9ab6275255cefb65d84'; // MRR2-R
const PK_ONE = '78af7025644e3b17abf64729ed04bfcc7c1b41c53eb3a4eba3f3a379a8bbc932'; // Quail Peak
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

const now = Date.now();
const iso = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();
function row(o) {
  return Object.assign({ pubkey: null, prefix: '', name: null, role: null, count: 1, score: 0, first_seen: iso(600), last_seen: iso(5),
    avg_snr: -4.5, observers: ['obs1'], ambiguous: false, counts_by_mode: { 1: o.count || 1 } }, o);
}
const LIST = { node: PK, total_observations: 0, neighbors: [
  row({ pubkey: PK_REAL, prefix: 'a3', name: 'A3 🌲 MADONNA', role: 'repeater', count: 40, score: 0.9, distance_km: 37.9 }),
  row({ prefix: 'c0', ambiguous: true, count: 20, score: 0.5, candidates: [
    { pubkey: CAND_1, name: 'DntnMarina Rptr mrymesh', role: 'repeater' },
    { pubkey: CAND_2, name: 'Tyler-R', role: 'repeater' }] }),
  row({ prefix: 'be12', ambiguous: true, unresolved: true, count: 5, score: 0.2 }),
  // A known node seen once: always shown (owner decision, F4).
  row({ pubkey: PK_WEAK, prefix: 'ec', name: 'OnceSeen', role: 'repeater', count: 1, score: 0.01 }),
  row({ prefix: 'c1', ambiguous: true, count: 2, score: 0.02, candidates: [
    { pubkey: CAND_1, name: 'WeakCandA', role: 'repeater' }, { pubkey: CAND_2, name: 'WeakCandB', role: 'repeater' }] }),
  row({ prefix: 'cafe01', ambiguous: true, unresolved: true, count: 1, score: 0.01 }),
  row({ prefix: 'cafe02', ambiguous: true, unresolved: true, count: 2, score: 0.02 }),
] };
// 7 visible rows (more than the pane's 5) and 2 weak ones.
const PANE_LIST = { node: PK_PANE, total_observations: 0, neighbors: [
  row({ pubkey: PK_MAP, prefix: '46', name: 'MRR2-R', role: 'repeater', count: 30, score: 0.8 }),
  row({ pubkey: PK_REAL, prefix: 'a3', name: 'A3', role: 'repeater', count: 29, score: 0.7 }),
  row({ pubkey: PK_WEAK, prefix: 'ec', name: 'N6IJ', role: 'repeater', count: 28, score: 0.6 }),
  row({ pubkey: CAND_1, prefix: '45', name: 'Dntn', role: 'repeater', count: 27, score: 0.5 }),
  row({ pubkey: CAND_2, prefix: '61', name: 'Tyler', role: 'repeater', count: 26, score: 0.4 }),
  row({ prefix: 'aa01', ambiguous: true, unresolved: true, count: 25, score: 0.3 }),
  row({ prefix: 'aa02', ambiguous: true, unresolved: true, count: 24, score: 0.2 }),
  row({ prefix: 'aa03', ambiguous: true, unresolved: true, count: 2, score: 0.02 }),
  row({ prefix: 'aa04', ambiguous: true, unresolved: true, count: 1, score: 0.01 }),
] };
// One weak ambiguous row: its name column is the narrowest case at 375 px
// (with overflow-wrap: anywhere it shrank to 65 px and broke "ambiguo/us").
const ONE_WEAK = { node: PK_ONE, total_observations: 1, neighbors: [
  row({ prefix: 'b4', ambiguous: true, count: 1, score: 0.01, candidates: [
    { pubkey: CAND_1, name: 'KO6DYK RPT 01', role: 'repeater' },
    { pubkey: CAND_2, name: 'Crayons Hill', role: 'repeater' }] }),
] };
const ALL_WEAK = { node: PK_WEAK, total_observations: 3, neighbors: [
  row({ prefix: '5b', ambiguous: true, count: 2, score: 0.02, candidates: [
    { pubkey: PK, name: 'PL@G 1W RAK Repeater', role: 'repeater' }, { pubkey: CAND_1, name: 'Other', role: 'repeater' }] }),
  row({ prefix: 'dd01', ambiguous: true, unresolved: true, count: 1, score: 0.01 }),
] };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, ctxOpts) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route(/\/api\/nodes\/[0-9a-f]+\/neighbors(\?|$)/, (route) => {
    const pk = new URL(route.request().url()).pathname.split('/')[3];
    const body = pk === PK ? LIST : pk === PK_WEAK ? ALL_WEAK : pk === PK_PANE ? PANE_LIST : pk === PK_ONE ? ONE_WEAK : null;
    if (!body) return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { ctx, page, errors };
}

const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));

// The neighbour section's state: heading, row kinds and labels, note, toggle.
function readSection(page, contentId, headerId) {
  return page.evaluate(([c, h]) => {
    const el = document.getElementById(c);
    const rows = Array.from(el.querySelectorAll('tbody tr'));
    const toggle = el.querySelector('.neighbor-weak-toggle');
    const note = el.querySelector('.neighbor-weak-note');
    return {
      heading: document.getElementById(h).textContent,
      kinds: rows.map(r => r.getAttribute('data-kind')),
      // An ambiguous row's name is its summary; the candidate list is inside the closed <details>.
      names: rows.map(r => (r.cells[0].querySelector('summary') || r.cells[0]).textContent.trim().replace(/\s+/g, ' ')),
      scores: rows.map(r => Number(r.cells[2].textContent)),
      confs: rows.map(r => (r.cells[6].querySelector('[title]') || {}).title || ''),
      table: !!el.querySelector('table'),
      note: note ? note.textContent.trim().replace(/\s+/g, ' ') : '',
      toggle: toggle ? toggle.textContent.trim() : '',
    };
  }, [contentId, headerId]);
}

async function waitRows(page, contentId, n) {
  await page.waitForFunction(([c, n]) => {
    const el = document.getElementById(c);
    return el && el.querySelectorAll('tbody tr').length === n;
  }, [contentId, n], { timeout: 15000 });
}

// A WebSocket advert as the server sends it, delivered to every listener
// (app.js's top-level wsListeners), as the socket's onmessage does.
async function wsAdvert(page, pk, name) {
  await page.evaluate(([pk, name]) => {
    const msg = { type: 'packet', data: { packet: { payload_type: 4, timestamp: new Date().toISOString() },
      decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { pubKey: pk, name: name } } } };
    // eslint-disable-next-line no-undef
    wsListeners.forEach((fn) => fn(msg));
  }, [pk, name || 'PL@G 1W RAK Repeater']);
}

// Words of the Neighbor cells that wrap: each word must sit on one line
// (review F1: overflow-wrap: anywhere broke "ambiguo/us" at 375 px).
async function brokenWords(page, sel) {
  return page.evaluate((sel) => {
    const out = [];
    document.querySelectorAll(sel).forEach((cell) => {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const re = /\S+/g;
        let m;
        while ((m = re.exec(n.data))) {
          const r = document.createRange();
          r.setStart(n, m.index);
          r.setEnd(n, m.index + m[0].length);
          const tops = new Set(Array.from(r.getClientRects()).filter(x => x.width > 0).map(x => Math.round(x.top)));
          if (tops.size > 1) out.push(m[0]);
        }
      }
    });
    return out;
  }, sel);
}

// A finger tap on the phone (tests/e2e-tap.js), a click on the desktop. Both
// look the control up again until it holds still, so a redraw of the node
// page between the lookup and the tap is survived (#1871). The page redraws
// once ~300 ms after a cold load when the node's answer came before the theme
// (nodes.js, theme-refresh). locator.scrollIntoViewIfNeeded() held one handle
// and failed with "Element is not attached to the DOM" when that redraw came
// between it and the tap.
function press(page, phone, sel, minHeight) {
  return phone ? tapWhenSettled(page, sel, { minHeight: minHeight || 44 }) : page.click(sel);
}

async function noOverflow(page) {
  const o = await page.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, w: window.innerWidth }));
  assert(o.sw <= o.w + 1, 'horizontal overflow: ' + JSON.stringify(o));
}

async function fullPageChecks(browser, base, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  const link = base + '/#/nodes/' + PK + '?section=node-neighbors';
  try {
    await step(label + ': a cold link hides the weak rows and says so', async () => {
      await page.goto(link);
      await waitRows(page, 'fullNeighborsContent', 4);
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (4 of 7)');
      assert.deepEqual(s.kinds.slice().sort(), ['ambiguous', 'resolved', 'resolved', 'unknown']);
      assert(s.names.includes('OnceSeen'), 'a known node seen once stays visible: ' + s.names.join(' | '));
      assert(!s.names.some(n => /^(c1|cafe01|cafe02) /.test(n)), s.names.join(' | '));
      assert(/^3 weak neighbors hidden: 1 ambiguous, 2 unknown \(weak means not tied to one known node and seen at most twice\)/.test(s.note), s.note);
      assert(!/resolved|score/.test(s.note), s.note);
      assert.equal(s.toggle, 'Include 3 weak');
      assert(!(await page.textContent('#fullNeighborsContent')).includes('(unknown)'));
    });

    await step(label + ': ambiguous expands to linked candidates; unknown shows its prefix; Conf kept', async () => {
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert(s.names.some(n => n === 'c0 ambiguous: 2 possible'), s.names.join(' | '));
      assert(s.names.some(n => n === 'be12 unknown node'), s.names.join(' | '));
      assert(s.confs.every(c => /^(HIGH|MEDIUM|LOW|AMBIGUOUS)$/.test(c)), s.confs.join(','));
      await press(page, phone, '#fullNeighborsContent .nb-candidates summary');
      const links = page.locator('#fullNeighborsContent .nb-candidate-list a');
      await links.first().waitFor({ state: 'visible' });
      const hrefs = await links.evaluateAll(as => as.map(a => [a.getAttribute('href'), a.textContent]));
      assert.deepEqual(hrefs, [['#/nodes/' + CAND_1, 'DntnMarina Rptr mrymesh'], ['#/nodes/' + CAND_2, 'Tyler-R']]);
      if (phone) {
        await noOverflow(page);
        const broken = await brokenWords(page, '#fullNeighborsContent td.nb-name-wrap');
        assert.deepEqual(broken, [], 'words broken in the middle: ' + broken.join(', '));
        const hs = await page.evaluate(() => ['.nb-candidates > summary', '.neighbor-weak-toggle']
          .map(q => Math.round(document.querySelector('#fullNeighborsContent ' + q).getBoundingClientRect().height)));
        assert(hs.every(h => h >= 44), 'tap heights ' + hs.join(','));
      }
    });

    await step(label + ': "Include 3 weak" shows 7 rows and writes ?neighbors=all', async () => {
      await press(page, phone, '#fullNeighborsContent .neighbor-weak-toggle');
      await waitRows(page, 'fullNeighborsContent', 7);
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (7)');
      assert.equal(s.toggle, 'Hide 3 weak');
      const p = await hashParams(page);
      assert.equal(p.neighbors, 'all');
      assert.equal(p.section, 'node-neighbors', 'other params kept');
    });

    await step(label + ': a re-render (theme-refresh) and a WebSocket advert keep all rows', async () => {
      await page.evaluate(() => { window.__oldCard = document.getElementById('fullNeighborsContent'); window.dispatchEvent(new Event('theme-refresh')); });
      await page.waitForFunction(() => document.getElementById('fullNeighborsContent') !== window.__oldCard, null, { timeout: 10000 });
      await waitRows(page, 'fullNeighborsContent', 7);
      await wsAdvert(page, PK);
      await page.waitForTimeout(300);
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert.equal(s.kinds.length, 7);
      assert.equal(s.heading, 'Neighbors (7)');
      assert.equal((await hashParams(page)).neighbors, 'all');
    });

    await step(label + ': sorting by Score still orders the rows', async () => {
      await press(page, phone, '#fullNeighborsContent th[data-sort-key="score"]', 24);
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      const desc = s.scores.slice().sort((a, b) => b - a), asc = desc.slice().reverse();
      assert(JSON.stringify(s.scores) === JSON.stringify(desc) || JSON.stringify(s.scores) === JSON.stringify(asc), s.scores.join(','));
    });

    await step(label + ': a cold ?neighbors=all link opens with all rows; toggling back removes it', async () => {
      await page.goto('about:blank');
      await page.goto(link + '&neighbors=all');
      await waitRows(page, 'fullNeighborsContent', 7);
      await press(page, phone, '#fullNeighborsContent .neighbor-weak-toggle');
      await waitRows(page, 'fullNeighborsContent', 4);
      const p = await hashParams(page);
      assert.equal(p.neighbors, undefined);
      assert.equal(p.section, 'node-neighbors');
    });

    await step(label + ': all rows weak is explained, not an empty table', async () => {
      await page.goto(base + '/#/nodes/' + PK_WEAK + '?section=node-neighbors');
      await page.waitForSelector('#fullNeighborsContent .neighbor-weak-note', { timeout: 15000 });
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (0 of 2)');
      assert(!s.table, 'no table');
      assert(/^All 2 neighbors are weak, so they are hidden: 1 ambiguous, 1 unknown/.test(s.note), s.note);
      assert.equal(s.toggle, 'Include 2 weak');
      if (phone) await noOverflow(page);
    });

    await step(label + ': one weak neighbor: correct grammar; its words stay whole on the phone', async () => {
      await page.goto(base + '/#/nodes/' + PK_ONE + '?section=node-neighbors');
      await page.waitForSelector('#fullNeighborsContent .neighbor-weak-note', { timeout: 15000 });
      let s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert(/^The only neighbor is weak, so it is hidden: 1 ambiguous/.test(s.note), s.note);
      await press(page, phone, '#fullNeighborsContent .neighbor-weak-toggle');
      await waitRows(page, 'fullNeighborsContent', 1);
      s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert.deepEqual(s.names, ['b4 ambiguous: 2 possible']);
      await press(page, phone, '#fullNeighborsContent .nb-candidates summary');
      await page.locator('#fullNeighborsContent .nb-candidate-list a').first().waitFor({ state: 'visible' });
      if (phone) {
        await noOverflow(page);
        const broken = await brokenWords(page, '#fullNeighborsContent td.nb-name-wrap');
        assert.deepEqual(broken, [], 'words broken in the middle: ' + broken.join(', '));
      }
    });

    await step(label + ': a real (unstubbed) list renders through the helper', async () => {
      await page.goto(base + '/#/nodes/' + PK_REAL + '?section=node-neighbors&neighbors=all');
      await page.waitForFunction(() => { const h = document.getElementById('fullNeighborsHeader'); return !!h && /^Neighbors \(\d+\)$/.test(h.textContent); }, null, { timeout: 15000 });
      const s = await readSection(page, 'fullNeighborsContent', 'fullNeighborsHeader');
      assert(s.kinds.every(k => /^(resolved|ambiguous|unknown)$/.test(k)), s.kinds.join(','));
      assert(!(await page.textContent('#fullNeighborsContent')).includes('(unknown)'));
      if (phone) await noOverflow(page);
    });

    await step(label + ': no page errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    await ctx.close();
  }
}

async function paneChecks(browser, base) {
  const { ctx, page, errors } = await newPage(browser, DESKTOP);
  try {
    await step('1280x800 pane: same helper; toggle writes ?neighbors=all; a WS advert keeps it', async () => {
      await page.goto(base + '/#/nodes?node=' + PK);
      await waitRows(page, 'panelNeighborsContent', 4);
      let s = await readSection(page, 'panelNeighborsContent', 'panelNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (4 of 7)');
      assert(s.names.includes('be12 unknown node') && s.names.includes('c0 ambiguous: 2 possible'), s.names.join(' | '));
      // 4 visible rows fit the pane's 5: no #855 expander (M10).
      assert.equal(await page.$$eval('#panelNeighborsContent .show-all-neighbors-btn', (b) => b.length), 0, 'no #855 expander for 4 visible rows');
      await page.click('#panelNeighborsContent .neighbor-weak-toggle');
      // 7 visible rows, the pane shows its first 5 (#855).
      await waitRows(page, 'panelNeighborsContent', 5);
      s = await readSection(page, 'panelNeighborsContent', 'panelNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (7)');
      assert.equal((await page.textContent('#panelNeighborsContent .show-all-neighbors-btn')).trim(), 'Show 2 more');
      let p = await hashParams(page);
      assert.equal(p.node, PK);
      assert.equal(p.neighbors, 'all');
      // An advert of a listed node updates its list row in place (debounced
      // 5 s, nodes.js wsHandler): wait until the list shows the new name.
      await wsAdvert(page, PK, 'PL@G WS 1340');
      await page.waitForFunction(() => document.body.textContent.includes('PL@G WS 1340'), null, { timeout: 15000 });
      s = await readSection(page, 'panelNeighborsContent', 'panelNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (7)');
      p = await hashParams(page);
      assert.equal(p.neighbors, 'all');
      assert.equal(p.node, PK);
    });
    await step('1280x800 pane: 7 visible + 2 weak: "Show 2 more", one listener, one navigation per Map click', async () => {
      await page.goto(base + '/#/nodes?node=' + PK_PANE);
      await waitRows(page, 'panelNeighborsContent', 5);
      let s = await readSection(page, 'panelNeighborsContent', 'panelNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (7 of 9)');
      assert.equal(s.toggle, 'Include 2 weak');
      assert.equal((await page.textContent('#panelNeighborsContent .show-all-neighbors-btn')).trim(), 'Show 2 more');
      await page.click('#panelNeighborsContent .show-all-neighbors-btn');
      await waitRows(page, 'panelNeighborsContent', 7);
      await page.click('#panelNeighborsContent .neighbor-weak-toggle');
      await waitRows(page, 'panelNeighborsContent', 9);
      await page.click('#panelNeighborsContent .neighbor-weak-toggle');
      await waitRows(page, 'panelNeighborsContent', 7);
      s = await readSection(page, 'panelNeighborsContent', 'panelNeighborsHeader');
      assert.equal(s.heading, 'Neighbors (7 of 9)');
      // Four renders of the same container: still one click listener on it.
      const cdp = await page.context().newCDPSession(page);
      const { result } = await cdp.send('Runtime.evaluate', { expression: "document.getElementById('panelNeighborsContent')" });
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      assert.equal(listeners.filter(l => l.type === 'click').length, 1, JSON.stringify(listeners.map(l => l.type)));
      await cdp.detach();
      // One Map click: one hash write, one hashchange, on the map.
      await page.evaluate(() => {
        window.__hc = 0;
        window.addEventListener('hashchange', () => { window.__hc++; });
      });
      await page.click('#panelNeighborsContent .neighbor-show-map[data-pubkey="' + PK_MAP + '"]');
      await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => location.hash), '#/map?node=' + PK_MAP);
      assert.equal(await page.evaluate(() => window.__hc), 1);
    });
    await step('1280x800 pane: no page errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1340-'));
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {});
    console.log('\n#1340 M2 neighbour list E2E on ' + server.base);
    await fullPageChecks(browser, server.base, '1280x800', DESKTOP);
    await fullPageChecks(browser, server.base, '375x560', PHONE);
    await paneChecks(browser, server.base);
  } catch (e) {
    failed++;
    console.error('  ✗ setup: ' + (e && e.stack || e));
    if (server) console.error(server.log().slice(-3000));
  } finally {
    await browser.close();
    await stop(server && server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
