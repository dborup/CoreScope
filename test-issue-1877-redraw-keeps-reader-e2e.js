#!/usr/bin/env node
/**
 * E2E (#1877, #1876): a redraw of the node page keeps what the reader did,
 * and the packet detail's byte table describes the bytes it shows.
 *
 * The node page is drawn again after every theme, timestamp-mode or
 * customizer change, and about 300 ms after a cold load in about one load in
 * three (the load-time theme-refresh). Here the redraw is the timestamp-mode
 * change (app.js sends a theme-refresh without a time, which always
 * redraws). /api/nodes/<pk>/neighbors of one fixture node is answered in the
 * browser in the server's shape (as test-issue-1340-neighbor-list-e2e.js
 * does), so the list has an ambiguous row; everything else is the server's.
 *
 * Asserts, at 1280x800 and at 375x560 with touch (real taps):
 *   1. #1877 an "ambiguous: N possible" list opened with a tap or a click
 *      is still open after a redraw (same neighbour), the other one stays
 *      closed; the rows, ?neighbors=all and the scroll position are kept;
 *   2. #1877 with the keyboard focus on a candidate link in that list, the
 *      focus is on the same candidate after the redraw;
 *   3. #1877 ?section=node-neighbors: during the 10 s hold, a scroll made
 *      with no mouse, touch, wheel or key right after a redraw is not undone;
 *   4. #1877 desktop: the side pane's list stays open across a redraw;
 *   5. #1876 #/packets/fae0c9e6d357a814 (seed-1486-1791-packets.sql: an
 *      observation with no frame of its own, path ["AA"], shown with the
 *      transmission's bytes, path length 0x00): the byte table names no hop
 *      the bytes do not have, says in one sentence that the observation
 *      reported AA, and the summary's Path row still shows AA;
 *   6. #1877 Analytics > Hash Stats, "Nodes by hash size" (#2052; "Still on
 *      1-byte" before it): "Show all N" opened
 *      with a tap or a click stays open across a redraw of the tab
 *      (theme-refresh), with every row, the count and the focus on its
 *      button; a filter change afterwards, and leaving the tab and coming
 *      back, start folded as before;
 *   7. no page error.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1877-redraw-keeps-reader-e2e.js
 * (a server on the fixture prepared by scripts/prepare-e2e-fixture.sh).
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PK = '5b9839e58ae312ecc8624a8f374cf57a1b5b631fb00ec0124c9ab9de2be9f229'; // PL@G 1W RAK Repeater
const PK_PANE = '427394a78cb23d3935a3125895b242b2802a6cdcfa41b6fb60a32d9c68ab4d24'; // Fort Ord Repeater
const CAND_1 = '45968b2ef0766c448f9f2af59d796a0b3249dae9b3731c7bb379d2a992535373';
const CAND_2 = '61ad1f628d408f2c763b535faf28c05981469ad3ffb1c5031d1e742adc30e3f7';
const SEED_HASH = 'fae0c9e6d357a814';
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

const now = Date.now();
const iso = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();
function row(o) {
  return Object.assign({ pubkey: null, prefix: '', name: null, role: null, count: 1, score: 0, first_seen: iso(600), last_seen: iso(5),
    avg_snr: -4.5, observers: ['obs1'], ambiguous: false, counts_by_mode: { 1: o.count || 1 } }, o);
}
// c0: an ambiguous neighbour (shown); c1: a weak one (shown with
// ?neighbors=all). Twelve known neighbours make the page long enough to
// scroll on both sizes.
function list(node) {
  const neighbors = [
    row({ prefix: 'c0', ambiguous: true, count: 60, score: 0.9, candidates: [
      { pubkey: CAND_1, name: 'Candidate One', role: 'repeater' },
      { pubkey: CAND_2, name: 'Candidate Two', role: 'repeater' }] }),
    row({ prefix: 'c1', ambiguous: true, count: 2, score: 0.02, candidates: [
      { pubkey: CAND_1, name: 'Weak One', role: 'repeater' }, { pubkey: CAND_2, name: 'Weak Two', role: 'repeater' }] }),
  ];
  for (let i = 0; i < 12; i++) {
    neighbors.push(row({ pubkey: CAND_1.slice(0, 62) + String(10 + i), prefix: 'd' + i.toString(16), name: 'Known ' + i, role: 'repeater', count: 50 - i, score: 0.8 - i / 100 }));
  }
  return { node, total_observations: 0, neighbors };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, ctxOpts) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route(/\/api\/nodes\/[0-9a-f]+\/neighbors(\?|$)/, (route) => {
    const pk = new URL(route.request().url()).pathname.split('/')[3];
    if (pk !== PK && pk !== PK_PANE) return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list(pk)) });
  });
  return { ctx, page, errors };
}

// The candidate list of the row with hop prefix `prefix`, found by the
// prefix it shows (not by an attribute the fix adds, so the steps fail on
// the old page for the reason they are about).
const summary = (page, contentId, prefix) => page.locator('#' + contentId + ' details.nb-candidates > summary')
  .filter({ has: page.locator('code.nb-prefix', { hasText: new RegExp('^' + prefix + '$') }) });
const isOpen = (loc) => loc.evaluate((s) => s.parentElement.open);

async function waitRows(page, contentId) {
  await page.waitForFunction((c) => {
    const el = document.getElementById(c);
    return el && el.querySelectorAll('tbody tr').length > 0;
  }, contentId);
}

// The node page drawn again, as a timestamp-mode change does (app.js:
// theme-refresh with no time, which always redraws). Waits until the
// neighbour list is a new element (the redraw replaced it) with its rows.
async function redraw(page, contentId) {
  await page.evaluate((c) => {
    document.getElementById(c).setAttribute('data-before-redraw', '');
    window.dispatchEvent(new Event('timestamp-mode-changed'));
  }, contentId);
  await page.waitForFunction((c) => {
    const el = document.getElementById(c);
    return el && !el.hasAttribute('data-before-redraw') && el.querySelectorAll('tbody tr').length > 0;
  }, contentId);
}

function readList(page, contentId) {
  return page.evaluate((c) => {
    const el = document.getElementById(c);
    const a = document.activeElement;
    const d = a && a.closest('details');
    return {
      open: Array.from(el.querySelectorAll('details.nb-candidates'), (d) => d.querySelector('code.nb-prefix').textContent + (d.open ? ':open' : ':closed')),
      rows: el.querySelectorAll('tbody tr').length,
      focus: a && el.contains(a) ? { tag: a.tagName, href: a.getAttribute('href'), list: d ? d.querySelector('code.nb-prefix').textContent : null } : null,
      hash: location.hash,
    };
  }, contentId);
}

// Waits until the ?section= arrival has put the section at the top of the
// box and the box stands still (two reads 300 ms apart).
async function waitArrival(page, sectionId) {
  let prev = null;
  for (let i = 0; i < 60; i++) {
    const m = await page.evaluate((id) => {
      const box = document.getElementById('nodeFullBody'), el = document.getElementById(id);
      if (!box || !el) return null;
      return { top: box.scrollTop, off: Math.round(el.getBoundingClientRect().top - box.getBoundingClientRect().top) };
    }, sectionId);
    if (m && prev && Math.abs(m.off) <= 3 && m.top === prev.top) return m;
    prev = m;
    await page.waitForTimeout(300);
  }
  throw new Error('the section did not arrive at the top: ' + JSON.stringify(prev));
}

async function fullPageList(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  const C = 'fullNeighborsContent';
  try {
    await page.goto(BASE + '/#/nodes/' + PK + '?section=node-neighbors&neighbors=all', { waitUntil: 'domcontentloaded' });
    await waitRows(page, C);
    await waitArrival(page, 'node-neighbors');

    await step(label + ': #1877 a redraw keeps the open candidate list, the rows, ?neighbors=all and the scroll', async () => {
      // A real tap on the phone, a click on the desktop. Either ends the hold.
      const c0 = summary(page, C, 'c0');
      if (phone) await c0.tap(); else await c0.click();
      await page.waitForFunction(() => document.querySelector('#fullNeighborsContent details.nb-candidates[open]'));
      assert(await isOpen(c0), 'set-up: c0 is open');
      await page.waitForTimeout(400); // the page has stopped moving
      const before = await readList(page, C);
      const top = await page.evaluate(() => document.getElementById('nodeFullBody').scrollTop);
      assert.deepEqual(before.open, ['c0:open', 'c1:closed']);
      await redraw(page, C);
      const after = await readList(page, C);
      assert.deepEqual(after.open, ['c0:open', 'c1:closed'], 'the open list closed on the redraw');
      assert.equal(after.rows, before.rows, 'rows');
      assert(after.hash.includes('neighbors=all'), 'the hash lost ?neighbors=all: ' + after.hash);
      const topAfter = await page.evaluate(() => document.getElementById('nodeFullBody').scrollTop);
      assert(Math.abs(topAfter - top) <= 1, 'the scroll moved: ' + top + ' -> ' + topAfter);
    });

    await step(label + ': #1877 the keyboard focus on a candidate stays on it across a redraw', async () => {
      const c0 = summary(page, C, 'c0');
      if (!(await isOpen(c0))) { if (phone) await c0.tap(); else await c0.click(); }
      await c0.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      const before = await readList(page, C);
      assert.deepEqual(before.focus, { tag: 'A', href: '#/nodes/' + CAND_2, list: 'c0' }, 'set-up: the second candidate has the focus');
      await redraw(page, C);
      const after = await readList(page, C);
      assert.deepEqual(after.focus, before.focus, 'the focus left the candidate');
      assert.deepEqual(after.open, ['c0:open', 'c1:closed']);
    });

    await step(label + ': no page error', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function holdChecks(browser, label, ctxOpts) {
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  try {
    await step(label + ': #1877 a script scroll right after a redraw, during the ?section= hold, is not undone', async () => {
      await page.goto(BASE + '/#/nodes/' + PK + '?section=node-neighbors', { waitUntil: 'domcontentloaded' });
      await waitRows(page, 'fullNeighborsContent');
      await waitArrival(page, 'node-neighbors');
      // The redraw, then a scroll with no input event before the hold's
      // next run (every 250 ms): at the first change of the page after the
      // redraw has put scrollTop back (a MutationObserver runs right after
      // the redraw's own code).
      const s = await page.evaluate(() => new Promise((resolve) => {
        const box = document.getElementById('nodeFullBody');
        const old = document.getElementById('fullNeighborsContent');
        // The hold turns scroll anchoring off on the box while it runs
        // (deep-link-scroll.js, #1512): without it this step tests nothing.
        const holding = box.style.overflowAnchor === 'none';
        const mo = new MutationObserver(() => {
          if (document.getElementById('fullNeighborsContent') === old) return;
          mo.disconnect();
          const before = box.scrollTop;
          box.scrollTop = before - 200;
          resolve({ holding, before, to: box.scrollTop });
        });
        mo.observe(box, { childList: true, subtree: true });
        window.dispatchEvent(new Event('timestamp-mode-changed'));
      }));
      assert(s.holding, 'set-up: the ?section= hold was over before the redraw');
      assert(s.before - s.to >= 150, 'set-up: the box scrolled up: ' + JSON.stringify(s));
      await page.waitForTimeout(1500); // six runs of the hold
      const m = await page.evaluate(() => {
        const box = document.getElementById('nodeFullBody'), el = document.getElementById('node-neighbors');
        return { top: box.scrollTop, off: Math.round(el.getBoundingClientRect().top - box.getBoundingClientRect().top) };
      });
      assert(Math.abs(m.top - s.to) <= 1, 'the hold moved the page back: ' + JSON.stringify({ s, m }));
      assert(m.off > 100, 'the section is back at the top: ' + JSON.stringify(m));
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

// Analytics > Hash Stats, "Nodes by hash size" (#2052, which replaced
// #1788's "Still on 1-byte"): the real /api/analytics/hash-sizes answer of
// the fixture (more than 10 rows).
const OB = '#hashNodesSection';
const OB_BTN = OB + ' #hashNodesShowAll';
const readOneByte = (page) => page.evaluate((sel) => {
  const btn = document.querySelector(sel + ' #hashNodesShowAll');
  return {
    expanded: btn ? btn.getAttribute('aria-expanded') : null,
    text: btn ? btn.textContent.trim() : null,
    rows: document.querySelectorAll(sel + ' #hashNodesTable tbody:not([hidden]) tr').length,
    count: (document.querySelector(sel + ' #hashNodesCount') || {}).textContent || null,
    focused: !!btn && document.activeElement === btn,
  };
}, OB);

async function redrawAnalytics(page) {
  await page.evaluate((sel) => {
    document.querySelector(sel).setAttribute('data-before-redraw', '');
    window.dispatchEvent(new CustomEvent('theme-refresh'));
  }, OB);
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return el && !el.hasAttribute('data-before-redraw') && el.querySelector('#hashNodesShowAll');
  }, OB);
}

async function hashStatsChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  const press = async (sel) => { const l = page.locator(sel).first(); if (phone) await l.tap(); else await l.click(); };
  try {
    await step(label + ': #1877 Hash Stats "Show all" stays open across a redraw of the tab, with the focus on its button', async () => {
      await page.goto(BASE + '/#/analytics?tab=hashsizes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(OB_BTN);
      // The load-time theme-refresh redraws the tab once: wait it out, so the
      // press below is not the one it undoes (#1788's flake).
      await page.waitForTimeout(1200);
      await press(OB_BTN);
      await page.waitForFunction((b) => document.querySelector(b).getAttribute('aria-expanded') === 'true', OB_BTN);
      await page.focus(OB_BTN);
      const before = await readOneByte(page);
      assert(before.rows > 10, 'set-up: more than 10 rows: ' + JSON.stringify(before));
      assert.deepEqual([before.expanded, before.text, before.focused], ['true', 'Show fewer', true]);
      const top = await page.evaluate(() => document.scrollingElement.scrollTop);
      await redrawAnalytics(page);
      const after = await readOneByte(page);
      assert.deepEqual(after, before, 'the redraw closed the list or dropped the focus');
      const topAfter = await page.evaluate(() => document.scrollingElement.scrollTop);
      assert(Math.abs(topAfter - top) <= 1, 'the page scrolled: ' + top + ' -> ' + topAfter);
    });

    await step(label + ': #1877 Hash Stats: a filter change, or leaving the tab and coming back, starts folded as before', async () => {
      // Open (a redraw keeps it), then another filter: folded.
      if ((await readOneByte(page)).expanded !== 'true') await press(OB_BTN);
      const other = await page.evaluate((sel) => {
        const b = Array.from(document.querySelectorAll(sel + ' [data-hash-filter="ev"]')).find((x) => x.dataset.value !== 'all');
        return b ? b.dataset.value : null;
      }, OB);
      assert(other, 'set-up: a filter other than All');
      await press(OB + ' [data-hash-filter="ev"][data-value="' + other + '"]');
      await page.waitForFunction((o) => location.hash.includes('ev=' + o), other);
      await press(OB + ' [data-hash-filter="ev"][data-value="all"]');
      await page.waitForFunction((b) => { const x = document.querySelector(b); return x && x.getAttribute('aria-expanded') === 'false'; }, OB_BTN);
      await press(OB_BTN);
      await page.waitForFunction((b) => document.querySelector(b).getAttribute('aria-expanded') === 'true', OB_BTN);
      await press('.tab-btn[data-tab="collisions"]');
      await page.waitForFunction(() => !document.querySelector('#hashNodesSection'));
      await press('.tab-btn[data-tab="hashsizes"]');
      await page.waitForSelector(OB_BTN);
      assert.equal((await readOneByte(page)).expanded, 'false', 'the list was open on coming back to the tab');
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function paneChecks(browser) {
  const { ctx, page, errors } = await newPage(browser, DESKTOP);
  const C = 'panelNeighborsContent';
  try {
    await step('1280x800 side pane: #1877 a redraw keeps the open candidate list', async () => {
      await page.goto(BASE + '/#/nodes?node=' + PK_PANE, { waitUntil: 'domcontentloaded' });
      await waitRows(page, C);
      const c0 = summary(page, C, 'c0');
      await c0.click();
      assert(await isOpen(c0), 'set-up: c0 is open');
      await redraw(page, C);
      const after = await readList(page, C);
      assert.deepEqual(after.open, ['c0:open'], 'the open list closed on the redraw');
      assert.equal(after.rows, 5, 'the pane draws its 5 rows');
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function packetChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors } = await newPage(browser, ctxOpts);
  try {
    await step(label + ': #1876 the byte table describes the bytes shown, and says the observation reported AA', async () => {
      await page.goto(BASE + '/#/packets/' + SEED_HASH, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.field-table', { state: 'attached' });
      // At 480 px and less "Show raw bytes" starts closed: a real tap opens it.
      if (phone) {
        await page.tap('details.detail-technical > summary');
        await page.waitForSelector('.field-table', { state: 'visible' });
      }
      const t = await page.evaluate(() => {
        const table = document.querySelector('.field-table');
        const rows = Array.from(table.querySelectorAll('tr'), (r) => Array.from(r.cells, (c) => c.textContent.trim().replace(/\s+/g, ' ')));
        const path = document.querySelector('.detail-path-hops');
        const note = table.querySelector('.field-path-note');
        return {
          pathLength: (rows.find((r) => r[1] === 'Path Length') || [])[2],
          sections: rows.filter((r) => r.length === 1).map((r) => r[0]),
          hops: rows.filter((r) => /^Hop \d+ — /.test(r[1] || '')).length,
          note: note ? note.textContent.trim() : null,
          noteVisible: !!note && note.getClientRects().length > 0,
          // The summary's Path row: the observation's own hops, by prefix.
          summaryPath: path ? Array.from(path.querySelectorAll('.hop'), (h) => (h.getAttribute('title') || '').split(' ')[0]) : null,
        };
      });
      assert.equal(t.pathLength, '0x00', JSON.stringify(t));
      assert(!t.sections.some((s) => /^Path \(/.test(s)), 'the table names a path the bytes do not have: ' + JSON.stringify(t));
      assert.equal(t.hops, 0, JSON.stringify(t));
      assert.equal(t.note, 'This observation reported the path AA, not the one in these bytes.');
      assert(t.noteVisible, 'the note is not shown');
      assert.deepEqual(t.summaryPath, ['AA'], 'the summary lost the observation\'s path: ' + JSON.stringify(t));
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1877 / #1876 a redraw keeps the reader\'s list and place; the byte table describes its bytes (' + BASE + ') ===');
  try {
    for (const [label, opts] of [['1280x800', DESKTOP], ['375x560 touch', PHONE]]) {
      await fullPageList(browser, label, opts);
      await holdChecks(browser, label, opts);
      await packetChecks(browser, label, opts);
      await hashStatsChecks(browser, label, opts);
    }
    await paneChecks(browser);
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
