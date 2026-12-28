#!/usr/bin/env node
/**
 * E2E (#1832): the Map button in the Neighbors table is never cut off.
 *
 * `.data-table td` has `max-width: 0; overflow: hidden`, so a cell never
 * widens its column; the button column took its width from an empty header
 * and clipped the button at every width. The suite starts its own server
 * (CORESCOPE_SERVER_BIN) on a migrated copy of the e2e fixture through the
 * #1055 harness (tests/e2e-1055-live.js). The node pages are real; only
 * /api/nodes/<pk>/neighbors of one node is answered in the browser with 48
 * real fixture nodes that have a position, in the server's own shape.
 *
 * Asserts, on the full node page and in the side pane (#/nodes?node=), at
 * 375x560 (touch), 768x800, 1280x800 and 1900x1000, light and dark:
 *   1. every Map button lies wholly inside its cell and inside its card (or
 *      the card's sideways scroll box), and is at least 44 px wide and high;
 *   2. the button column's header has a name for screen readers;
 *   3. elementFromPoint at the centre of the first button is that button;
 *   4. a tap (click on desktop) on it opens the map with that neighbour's
 *      popup open;
 *   5. the page never scrolls sideways; no page error;
 *   6. at the same four sizes, Analytics > Distance (Top 20 Longest Hops,
 *      Top 10 Longest Multi-Hop Paths, the same fault): every View path
 *      button is inside its cell, hit-testable at its centre, its table's
 *      scroll box stays inside the viewport, and its header is named for
 *      screen readers (its click is not this issue's).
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

const PK = '5b9839e58ae312ecc8624a8f374cf57a1b5b631fb00ec0124c9ab9de2be9f229'; // PL@G 1W RAK Repeater
const N_NEIGHBORS = 48; // the reported node had 48
const SIZES = [
  { label: '375x560', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
  { label: '768x800', opts: { viewport: { width: 768, height: 800 } } },
  { label: '1280x800', opts: { viewport: { width: 1280, height: 800 } } },
  { label: '1900x1000', opts: { viewport: { width: 1900, height: 1000 } } },
];
const VIEWS = [
  { name: 'full page', hash: '#/nodes/' + PK + '?section=node-neighbors', content: '#fullNeighborsContent' },
  // The side pane exists from 1024 px; narrower, #/nodes?node= opens the
  // full page (<= 640 px) or the slide-over (641-1023 px), which has no
  // Neighbors table.
  { name: 'side pane', hash: '#/nodes?node=' + PK, content: '#panelNeighborsContent', minWidth: 1024 },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// 48 real fixture nodes with a position, as /api/nodes/<pk>/neighbors rows.
async function neighborList(base) {
  const res = await fetch(base + '/api/nodes?limit=500');
  const body = await res.json();
  const nodes = (body.nodes || body).filter(n => n.public_key !== PK && n.lat && n.lon && n.name);
  assert(nodes.length >= N_NEIGHBORS, 'fixture has ' + nodes.length + ' placed nodes');
  const now = Date.now();
  return { node: PK, total_observations: 0, neighbors: nodes.slice(0, N_NEIGHBORS).map((n, i) => ({
    pubkey: n.public_key, prefix: n.public_key.slice(0, 2), name: n.name, role: n.role || 'repeater',
    count: 200 - i, score: Math.max(0.05, 1 - i / 60), first_seen: new Date(now - 864e5).toISOString(),
    last_seen: new Date(now - (i + 1) * 60000).toISOString(), avg_snr: -4.5, observers: ['obs1'],
    ambiguous: false, counts_by_mode: { 1: 200 - i }, distance_km: 1 + i * 1.7,
  })) };
}

// Geometry of every Map button in the view: inside its cell, inside its card
// (or the card's sideways scroll box), its size, what is at its centre.
function measure(page, content) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const card = el.closest('.node-full-card, .node-detail-section');
    const btns = Array.from(el.querySelectorAll('.neighbor-show-map'));
    const r = (e) => e.getBoundingClientRect();
    const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
    // The clip box: the nearest ancestor of the table that clips sideways
    // (a scroll box inside the card), else the card's padding box.
    function clipBox(b) {
      for (let p = b.parentElement; p && p !== card; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if (ox !== 'visible') {
          const pr = r(p);
          return { left: pr.left + p.clientLeft, top: pr.top + p.clientTop, right: pr.left + p.clientLeft + p.clientWidth, bottom: pr.top + p.clientTop + p.clientHeight, scroller: ox === 'auto' || ox === 'scroll' ? p : null };
        }
      }
      const cr = r(card);
      return { left: cr.left + card.clientLeft, top: cr.top + card.clientTop, right: cr.left + card.clientLeft + card.clientWidth, bottom: cr.top + card.clientTop + card.clientHeight, scroller: null };
    }
    const th = el.querySelector('thead th:last-child');
    const out = { n: btns.length, bad: [], small: [], header: th ? th.textContent.trim() : null };
    btns.forEach((b, i) => {
      const td = b.closest('td');
      const box = clipBox(b);
      // A sideways scroll box: what counts is the part scrolled into view.
      if (box.scroller) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const now = clipBox(b);
      const br = r(b), tr = r(td);
      if (!inside(br, tr)) out.bad.push(i + ': not in cell ' + JSON.stringify([Math.round(br.left), Math.round(br.right), Math.round(tr.left), Math.round(tr.right)]));
      else if (!inside(br, now)) out.bad.push(i + ': not in card ' + JSON.stringify([Math.round(br.left), Math.round(br.right), Math.round(now.left), Math.round(now.right)]));
      if (br.width < 44 || br.height < 44) out.small.push(i + ': ' + Math.round(br.width) + 'x' + Math.round(br.height));
    });
    const first = btns[0];
    first.scrollIntoView({ block: 'center', inline: 'nearest' });
    const fr = r(first);
    const hit = document.elementFromPoint(fr.left + fr.width / 2, fr.top + fr.height / 2);
    out.hit = !!hit && first.contains(hit);
    out.hitWhat = hit ? hit.tagName + '.' + hit.className : null;
    out.firstPk = first.getAttribute('data-pubkey');
    out.sw = document.scrollingElement.scrollWidth;
    out.w = window.innerWidth;
    return out;
  }, content);
}

async function viewChecks(browser, base, list, size, theme, view) {
  const ctx = await browser.newContext(size.opts);
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route(/\/api\/nodes\/[0-9a-f]+\/neighbors(\?|$)/, (route) => {
    const pk = new URL(route.request().url()).pathname.split('/')[3];
    if (pk !== PK) return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
  });
  try {
    await step(size.label + ' ' + theme + ' ' + view.name + ': Map buttons whole, in cell and card, 44 px, hit-testable, tap opens the map', async () => {
      await page.goto(base + '/' + view.hash);
      await page.waitForSelector(view.content + ' .neighbor-show-map', { state: 'attached', timeout: 15000 });
      // The pane draws its first 5 rows (#855): show them all.
      const more = page.locator(view.content + ' .show-all-neighbors-btn');
      if (await more.count()) await more.click();
      await page.waitForFunction(([s, n]) => document.querySelectorAll(s + ' .neighbor-show-map').length === n, [view.content, N_NEIGHBORS], { timeout: 10000 });
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
      const m = await measure(page, view.content);
      assert.equal(m.n, N_NEIGHBORS);
      assert(!m.bad.length, m.bad.length + ' buttons cut off: ' + m.bad.slice(0, 3).join('; '));
      assert(!m.small.length, m.small.length + ' buttons under 44 px: ' + m.small.slice(0, 3).join('; '));
      assert(m.header, 'the button column header has no name');
      assert(m.hit, 'elementFromPoint at the first button centre is ' + m.hitWhat);
      assert(m.sw <= m.w + 1, 'page scrolls sideways: ' + m.sw + ' > ' + m.w);
      // The header's name is for screen readers only: not drawn.
      const hdr = await page.$eval(view.content + ' thead th:last-child', (th) => {
        const s = th.querySelector('.sr-only');
        return s ? { text: s.textContent.trim(), w: s.getBoundingClientRect().width } : null;
      });
      assert(hdr && hdr.text && hdr.w <= 1, 'header name not sr-only: ' + JSON.stringify(hdr));
      const target = list.neighbors.find(n => n.pubkey === m.firstPk);
      const btn = page.locator(view.content + ' .neighbor-show-map').first();
      if (size.opts.hasTouch) await btn.tap(); else await btn.click();
      await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
      assert.equal(await page.evaluate(() => location.hash), '#/map?node=' + m.firstPk);
      // The map centres on the neighbour and opens its popup.
      await page.waitForFunction((name) => {
        const p = document.querySelector('.leaflet-popup-content');
        return p && p.textContent.includes(name);
      }, target.name, { timeout: 15000 });
    });
    await step(size.label + ' ' + theme + ' ' + view.name + ': no page error', async () => { assert.deepEqual(errors, []); });
  } finally {
    await ctx.close();
  }
}

// The same fault in Analytics > Distance: the View path button under an
// empty header in Top 20 Longest Hops and Top 10 Longest Multi-Hop Paths.
async function distanceChecks(browser, base, size) {
  const ctx = await browser.newContext(size.opts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await step(size.label + ' Analytics Distance: View path buttons whole, in cell, named header, hit-testable', async () => {
      await page.goto(base + '/#/analytics?tab=distance');
      await page.waitForSelector('.dist-view-path', { state: 'attached', timeout: 15000 });
      const m = await page.evaluate(() => {
        const out = { tables: 0, n: 0, bad: [], headers: [], miss: [] };
        document.querySelectorAll('table.data-table').forEach((t) => {
          const btns = Array.from(t.querySelectorAll('.dist-view-path'));
          if (!btns.length) return;
          out.tables++;
          const th = t.querySelector('thead th:last-child .sr-only');
          out.headers.push(th ? th.textContent.trim() : '');
          btns.forEach((b, i) => {
            out.n++;
            b.scrollIntoView({ block: 'center', inline: 'nearest' });
            const br = b.getBoundingClientRect(), tr = b.closest('td').getBoundingClientRect();
            if (br.left < tr.left - 0.5 || br.right > tr.right + 0.5) out.bad.push(i + ': ' + JSON.stringify([Math.round(br.left), Math.round(br.right), Math.round(tr.left), Math.round(tr.right)]));
            const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
            if (!hit || !b.contains(hit)) out.miss.push(i + ': ' + (hit ? hit.tagName + '.' + hit.className : null));
          });
        });
        // The tables scroll inside their own box. (The tab's distance chart, an
        // 800 px SVG, overflows the page at 768 px on master too; not this issue.)
        out.boxes = Array.from(document.querySelectorAll('.analytics-table-scroll')).filter(b => b.querySelector('.dist-view-path'))
          .map(b => Math.round(b.getBoundingClientRect().right)).filter(r => r > window.innerWidth + 1);
        return out;
      });
      assert.equal(m.tables, 2, 'Distance tables with View path buttons');
      assert(!m.bad.length, m.bad.length + ' of ' + m.n + ' View path buttons cut off: ' + m.bad.slice(0, 3).join('; '));
      assert(!m.miss.length, 'elementFromPoint misses: ' + m.miss.slice(0, 3).join('; '));
      assert.deepEqual(m.headers, ['View path', 'View path']);
      assert.deepEqual(m.boxes, [], 'a table scroll box runs past the viewport');
    });
    await step(size.label + ' Analytics Distance: no page error', async () => { assert.deepEqual(errors, []); });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1832-'));
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {});
    console.log('\n#1832 Neighbors Map button E2E on ' + server.base);
    const list = await neighborList(server.base);
    for (const size of SIZES) {
      await distanceChecks(browser, server.base, size);
      for (const theme of ['light', 'dark']) {
        for (const view of VIEWS.filter(v => !v.minWidth || size.opts.viewport.width >= v.minWidth)) await viewChecks(browser, server.base, list, size, theme, view);
      }
    }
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
