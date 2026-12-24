#!/usr/bin/env node
/**
 * E2E (#1111 M2b): the Analytics Propagation tab against a real Go server.
 *
 * Two servers of its own, each on a migrated copy of the CI fixture
 * (E2E_FIXTURE_DB or test-fixtures/e2e-fixture.db):
 *   A. seeded with test-fixtures/seed-1111-long-hops.sql (two openings, a
 *      star around one node, a persistent link, a node name with markup)
 *      and config nodeBlacklist = [the seed's PRIV1111 node];
 *   B. the plain fixture: no long links (the empty state).
 *
 * Asserts:
 *   1. 1280x800 light and dark: status line, 2 opening cards, exactly the 3
 *      lifted hours of the two openings (the star's 12-packet hours are not
 *      lifted), the persistent link only under Persistent, the suspect star
 *      links badged and dotted, Hide suspect, clicking an opening makes
 *      exactly ONE /api/analytics/propagation?from=…Z&to=…Z request and
 *      lists that opening's links, clicking a row highlights its line on
 *      the map, the markup name renders as text, the filter notice says the
 *      tab is network-wide, no console errors;
 *   2. privacy: the blacklisted node's key and name appear in no network
 *      body and nowhere in the DOM;
 *   3. deep links: a cold load of each key, all keys together, a round trip
 *      (the URL after clicks reloads to the same state), unknown values
 *      dropped, and another tab clears every p* key;
 *   4. 375x560 touch, light and dark, cold start on Home with real taps
 *      (More → Analytics → Propagation → window → opening → Show map → a
 *      row → its node link): no sideways scroll, tap targets ≥ 44 px, the
 *      map 260 px and closed by default, a one-finger swipe on the open map
 *      scrolls the page and does not pan the map;
 *   5. the empty state on the plain fixture;
 *   6. axe: the CI ruleset (test-a11y-axe-1668.js) on the drawn tab at
 *      1200x900 and 375x812, light and dark;
 *   7. history (#1258): A keeps retention.packetDays 30 and B 14. Both walk
 *      their DB at startup (the suite waits for it). A serves and offers 30
 *      days (hours=720, rules.maxHours 720, the 30-day button and a
 *      720-hour timeline), still serves an old client's 336; while the walk
 *      runs the status reads "Loading history… (N of 30 days)" (A's own
 *      answer with history.loading set, as the walk of this small DB ends
 *      in milliseconds). B offers at most 14 days.
 *   8. not loaded is not empty (#1412), 1280x800 and 375x560 touch: while a
 *      sort is pending the links, counts and map stay, dimmed; an opening
 *      that fails shows no empty-list sentence and no (0) counts.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1111-propagation-tab-e2e.js
 *   E2E_SHOTS=/some/dir also writes screenshots.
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

const SHOTS = process.env.E2E_SHOTS || '';
const SEED = 'test-fixtures/seed-1111-long-hops.sql';
const HIDDEN_KEY = 'f21e1111e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0';
const HIDDEN_NAME = 'PRIV1111';
const MARKUP = 'E2E 1111 <img src=x onerror="window.__xss1111=1"> West 0';
const P_KEYS = ['pwin', 'popen', 'plist', 'pedge', 'pnoise', 'pmap'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}
const pathOf = (u) => new URL(u).pathname;

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1111-'));
  const A = await startServer(serverBin, path.join(tmp, 'a'), undefined, SEED, { nodeBlacklist: [HIDDEN_KEY], listLimits: { nodesMax: 5 }, retention: { packetDays: 30 } });
  // The plain fixture: a seed that inserts nothing.
  const emptySeed = path.join(tmp, 'empty.sql');
  fs.writeFileSync(emptySeed, 'SELECT 1;\n');
  // Its own port range: on macOS a probe of 127.0.0.1 succeeds on a port
  // the first server holds on the wildcard address, and B's health check
  // would then reach A.
  const portBase = Number(process.env.E2E_PORT_BASE || 13900);
  process.env.E2E_PORT_BASE = String(portBase + 100);
  const B = await startServer(serverBin, path.join(tmp, 'b'), undefined, path.relative(path.join(__dirname), emptySeed), { retention: { packetDays: 14 } });
  process.env.E2E_PORT_BASE = String(portBase);
  assert.notEqual(A.base, B.base);
  const browser = await chromium.launch();
  // #1258: the index is complete once the server's history walk is done.
  for (const srv of [A, B]) {
    for (let n = 0; ; n++) {
      const h = (await (await fetch(srv.base + '/api/analytics/propagation?hours=1')).json()).history;
      if (!h.loading) break;
      assert(n < 300, 'the history walk did not end: ' + JSON.stringify(h));
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const api = await (await fetch(A.base + '/api/analytics/propagation?hours=168')).json();

  async function newCtx(o) {
    o = o || {};
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((theme) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    return ctx;
  }
  async function newPage(ctx) {
    const page = await ctx.newPage();
    const errors = [], props = [], bodies = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    page.on('request', (r) => { if (pathOf(r.url()) === '/api/analytics/propagation') props.push(new URL(r.url()).search); });
    page.on('response', async (r) => {
      if (!pathOf(r.url()).startsWith('/api/')) return;
      try { bodies.push(await r.text()); } catch (_) { /* redirect or aborted */ }
    });
    return { page, errors, props, bodies };
  }
  const shown = (page) => page.waitForFunction(() => {
    const t = document.querySelector('.prop-an-status');
    return t && t.textContent.length > 0 && !document.querySelector('.prop-an[aria-busy]');
  }, null, { timeout: 20000 });
  // #1314 N4: page.click that says why when it fails. One review machine
  // saw the first click of step 1 hang at "waiting for element to be
  // visible, enabled and stable"; 32 runs on macOS, linux/arm64 and
  // linux/amd64 (CPU throttled and contended, tile servers unreachable)
  // never did, and the button's box held still in every animation frame.
  // Playwright's stable check needs animation frames, so on a failure the
  // error carries what tells the causes apart: whether frames still run,
  // the box per frame, and what is at its middle.
  async function click(page, sel) {
    try {
      await page.click(sel);
    } catch (e) {
      const d = await Promise.race([
        page.evaluate((s) => new Promise((resolve) => {
          const el = document.querySelector(s), boxes = [];
          let frames = 0;
          const done = () => {
            if (el) el.scrollIntoView({ block: 'center' }); // elementFromPoint reads the viewport only
            const r = el && el.getBoundingClientRect();
            const at = r && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            resolve({ frames, boxes, attached: !!el, hit: at ? at.tagName + '.' + at.className : null,
              visibility: document.visibilityState, scrollY: window.scrollY, busy: !!document.querySelector('[aria-busy]') });
          };
          const timer = setTimeout(done, 1000); // fewer than 10 frames in 1 s: frames are not running
          (function tick() {
            if (el) { const r = el.getBoundingClientRect(); boxes.push([r.x, r.y, r.width, r.height].map(Math.round).join()); }
            if (++frames < 10) requestAnimationFrame(tick);
            else { clearTimeout(timer); done(); }
          })();
        }), sel),
        new Promise((resolve) => setTimeout(() => resolve('the page did not answer in 5 s (main thread blocked?)'), 5000)),
      ]).catch((x) => 'diagnosis failed: ' + x);
      const note = '#1314 diagnosis of ' + sel + ': ' + JSON.stringify(d);
      e.message += '\n' + note;
      e.stack = note + '\n' + e.stack; // step() prints the stack, fixed when e was made
      throw e;
    }
  }
  const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
  const shot = async (page, name) => {
    if (!SHOTS) return;
    await page.waitForTimeout(400);
    // Chromium's full-page capture resets coarse pointer emulation, changing subsequent phone interactions.
    const touch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
    await page.screenshot({ path: path.join(SHOTS, '1111-' + name + '.png'), fullPage: !touch });
  };
  const rowKeys = (page) => page.$$eval('.prop-an-row', (rs) => rs.map((r) => r.getAttribute('data-edge')));
  const rowNames = (page) => page.$$eval('.prop-an-row .prop-an-row-names', (rs) => rs.map((r) => r.textContent));
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  const noHidden = async (page, bodies, where) => {
    const html = await page.content();
    assert(!html.includes(HIDDEN_KEY) && !html.includes(HIDDEN_NAME), where + ': the blacklisted node is in the DOM');
    bodies.forEach((b) => assert(!b.includes(HIDDEN_KEY) && !b.includes(HIDDEN_NAME) && !b.includes(HIDDEN_KEY.slice(0, 8)), where + ': the blacklisted node is in a network body'));
  };
  const ekey = (e) => e.from.publicKey + '-' + e.to.publicKey;
  const opening2h = api.openings.find((o) => o.hours === 2);
  const opening1h = api.openings.find((o) => o.hours === 1);
  const persistentKey = ekey(api.persistentEdges[0]);
  const westKeys = api.topEdges.filter((e) => /West/.test(e.from.name + e.to.name)).map(ekey);

  try {
    // ── 0. The seed shape the browser steps rely on ──
    await step('server: the seed gives 2 openings, 3 lifted hours, 6 suspect, 1 persistent and withholds the hidden link', async () => {
      assert.equal(api.openings.length, 2);
      assert(opening2h && opening1h, JSON.stringify(api.openings));
      assert.equal(api.buckets.filter((b) => b.lifted).length, 3);
      const star = api.buckets.filter((b) => b.uniquePackets >= 10 && !b.lifted);
      assert.equal(star.length, 4, 'star hours ' + JSON.stringify(star));
      star.forEach((b) => assert.equal(b.hubEdges, 0));
      assert.equal(api.suspectEdges.length, 6);
      assert.equal(api.persistentEdges.length, 1);
      assert.equal(api.withheldEdges, 1);
      assert.equal(westKeys.length, 6);
    });

    // ── 1. Desktop ──
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': timeline, cards, lists, one from/to request per opening, row → map highlight', async () => {
        const ctx = await newCtx({ theme });
        const { page, errors, props, bodies } = await newPage(ctx);
        await page.goto(A.base + '/#/analytics?tab=propagation', { waitUntil: 'domcontentloaded' });
        await shown(page);
        await page.waitForSelector('.prop-an-map .leaflet-interactive.prop-an-edge', { timeout: 15000 });
        assert.equal(await page.textContent('.prop-an-status'), '2 openings in the last 7 days · longest link within 700 km: 397 km');
        assert(/network-wide/.test(await page.textContent('.prop-an-scope-notice')));
        assert.equal(await page.locator('.prop-an-card').count(), 2);
        assert.equal(await page.locator('.prop-an-bar-lifted').count(), 3, 'the star lifted an hour');
        assert.equal(await page.locator('.prop-an-band').count(), 2);
        assert.deepEqual(props, ['?hours=168']);
        // The persistent link is only under Persistent; the star links are badged Suspect.
        assert(!(await rowKeys(page)).includes(persistentKey));
        assert.equal(await page.locator('.prop-an-row .prop-an-badge-suspect').count(), 6);
        assert.equal(await page.locator('.prop-an-map path.prop-an-edge-suspect').count(), 6);
        assert.equal(await page.locator('.prop-an-map path.prop-an-edge-persistent').count(), 1);
        // A theme token reaches the drawn line.
        const css = await page.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--prop-edge-suspect)'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; });
        assert.equal(await page.$eval('.prop-an-map path.prop-an-edge-suspect', (p) => getComputedStyle(p).stroke), css);
        await click(page, '.prop-an-list-btn[data-list="persistent"]');
        assert.deepEqual(await rowKeys(page), [persistentKey]);
        await click(page, '.prop-an-list-btn[data-list="suspect"]');
        assert.equal((await rowKeys(page)).length, 6);
        await click(page, '.prop-an-list-btn[data-list="top"]');
        await page.check('.prop-an-noise-input');
        assert.equal(await page.locator('.prop-an-row .prop-an-badge-suspect').count(), 0);
        assert.equal(await page.locator('.prop-an-map path.prop-an-edge-suspect').count(), 0);
        assert.equal((await hashParams(page)).pnoise, 'hide');
        await page.uncheck('.prop-an-noise-input');
        // The markup name is text.
        const names = await rowNames(page);
        assert(names.some((n) => n.includes(MARKUP)), 'markup name missing: ' + names.join(' | '));
        assert.equal(await page.locator('.prop-an-rows img, .prop-an-cards img, .leaflet-tooltip img').count(), 0);
        assert.equal(await page.evaluate(() => window.__xss1111), undefined);
        await shot(page, 'desktop-' + theme + '-window');
        // One opening → exactly one from/to request, with Z hours.
        await click(page, '.prop-an-card[data-open="' + opening2h.start.slice(0, 13) + '"]');
        await page.waitForFunction(() => /Showing the links heard/.test((document.querySelector('.prop-an-selected') || {}).textContent || ''));
        assert.deepEqual(props, ['?hours=168', '?from=' + encodeURIComponent(opening2h.start) + '&to=' + encodeURIComponent(opening2h.end)]);
        assert.deepEqual((await rowKeys(page)).slice().sort(), westKeys.slice().sort());
        assert.equal((await hashParams(page)).popen, opening2h.start.slice(0, 13));
        assert.equal(await page.locator('.prop-an-band-selected').count(), 1);
        await shot(page, 'desktop-' + theme + '-opening');
        // A row highlights its line on the map.
        const k = westKeys[2];
        await click(page, '.prop-an-row[data-edge="' + k + '"] .prop-an-show');
        assert.equal((await hashParams(page)).pedge, k);
        assert.equal(await page.locator('.prop-an-map path.prop-an-edge-selected').count(), 1);
        assert.equal(await page.locator('.prop-an-row.selected').count(), 1);
        await shot(page, 'desktop-' + theme + '-edge');
        // The map line's own click toggles it off.
        await page.$eval('.prop-an-map path.prop-an-edge-selected', (p) => p.dispatchEvent(new MouseEvent('click', { bubbles: true })));
        await page.waitForFunction(() => !document.querySelector('.prop-an-map path.prop-an-edge-selected'));
        assert.equal((await hashParams(page)).pedge, undefined);
        // Opening the explainer: it names the rules.
        await click(page, '.prop-an-how-sum');
        assert(/at least 2 bytes/.test(await page.textContent('.prop-an-how-body')));
        assert.equal(props.length, 2, 'more requests than the window and one opening: ' + props.join(' '));
        await noHidden(page, bodies, 'desktop ' + theme);
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }

    // #1229: real saved nodes, the bulk node directory and the seeded links API.
    for (const width of [1280, 375]) {
      for (const theme of ['light', 'dark']) {
        await step(width + ' ' + theme + ': sort and filter propagation links, reload and highlight the filtered map', async () => {
          const touch = width === 375;
          const ctx = await newCtx({ viewport: { width, height: 812 }, touch, theme });
          try {
            const { page, errors, props } = await newPage(ctx);
            page.setDefaultTimeout(10000);
            const activate = (loc) => touch ? loc.tap() : loc.click();
            const first = await (await fetch(A.base + '/api/nodes?role=repeater&geoFilter=0&limit=500')).json();
            assert.equal(first.limit, 5);
            assert.equal(first.nodes.length, 5);
            const firstKeys = new Set(first.nodes.map(n => n.public_key));
            const ownEdge = api.topEdges.find(e => e.to.name.includes('E2E 1111 East') && !firstKeys.has(e.to.publicKey));
            assert(ownEdge, 'saved repeater must fall beyond the clamped first page');
            const pickedEdge = api.topEdges.find(e => e.from.name === 'E2E 1111 Lolland 0');
            const own = ownEdge.to.publicKey, picked = pickedEdge.from.publicKey;
            const directory = await (await fetch(A.base + '/api/nodes?role=companion&geoFilter=0&limit=1')).json();
            const companion = directory.nodes[0];
            assert.equal(companion.role, 'companion');
            const saved = [{ pubkey: own, name: ownEdge.to.name }, { pubkey: companion.public_key, name: companion.name }];
            const useAccount = theme === 'dark';
            // In account mode the browser list deliberately contains a different repeater.
            await ctx.addInitScript(nodes => localStorage.setItem('meshcore-my-nodes', JSON.stringify(nodes)),
              useAccount ? [{ pubkey: picked, name: pickedEdge.from.name }] : saved);
            await page.goto(A.base + '/#/analytics?tab=propagation', { waitUntil: 'domcontentloaded' });
            await shown(page);
            const sort = page.locator('.prop-an-sort');
            assert.equal(await sort.inputValue(), 'packets');
            assert.deepEqual(await rowKeys(page), api.topEdges.map(ekey));
            // Sort independently of the server response order. The seed includes short busy links.
            const ranked = api.topEdges.slice().sort((a, b) => b.km - a.km || b.packets - a.packets || ekey(a).localeCompare(ekey(b)));
            assert.notDeepEqual(ranked.map(ekey), api.topEdges.map(ekey));
            async function expectRows(expected) {
              await page.waitForFunction(keys => {
                const rows = [...document.querySelectorAll('.prop-an-row')];
                return rows.length === keys.length && rows.every((r, i) => r.dataset.edge === keys[i]);
              }, expected);
            }
            const chips = page.locator('.prop-an-chip');
            const chipKeys = () => chips.evaluateAll(els => els.map(e => e.dataset.key).sort());
            await sort.selectOption({ label: 'Longest first' });
            await expectRows(ranked.map(ekey));
            assert.equal((await hashParams(page)).sort, 'km');
            assert.equal(new URLSearchParams(props[1]).get('sort'), 'km');
            assert.equal(props.length, 2, 'one request for changing sort');
            if (useAccount) await page.evaluate(nodes => window.MyNodes.setAccount('abcd1234', nodes, 20), saved);
            await activate(page.locator('.prop-an-mine'));
            await expectRows([ekey(ownEdge)]);
            assert.deepEqual(await chipKeys(), [own]);
            assert.equal((await hashParams(page)).nodes, own);
            assert.equal(new URLSearchParams(props[2]).get('nodes'), own);
            assert.equal(props.length, 3, 'one request for My nodes');
            const search = page.locator('.prop-an-search');
            await search.fill(touch ? picked.slice(0, 8) : 'Lolland 0');
            await activate(page.locator('.prop-an-result').filter({ hasText: pickedEdge.from.name }));
            const keys = [own, picked].sort();
            const filtered = ranked.filter(e => [ownEdge, pickedEdge].includes(e)).map(ekey);
            await expectRows(filtered);
            assert.deepEqual(await chipKeys(), keys);
            assert.equal((await hashParams(page)).nodes, keys.join(','));
            assert.equal(new URLSearchParams(props[3]).get('nodes'), keys.join(','));
            assert.equal(props.length, 4, 'one request for the searched repeater');
            assert(await sideways(page) <= 0, 'sideways scroll with two chips');
            await shot(page, '1229-controls-' + width + '-' + theme);
            await page.reload({ waitUntil: 'domcontentloaded' });
            await expectRows(filtered);
            assert.deepEqual(await chipKeys(), keys);
            assert.equal(await sort.inputValue(), 'km');
            await activate(page.locator('.prop-an-chip[data-key="' + own + '"]'));
            await expectRows([ekey(pickedEdge)]);
            assert.deepEqual(await chipKeys(), [picked]);
            assert.equal((await hashParams(page)).nodes, picked);
            await activate(page.locator('.prop-an-row .prop-an-show'));
            await page.waitForSelector('.prop-an-map path.prop-an-edge-selected');
            assert.equal(await page.locator('.prop-an-map path.prop-an-edge').count(), 1);
            assert.equal((await hashParams(page)).pedge, ekey(pickedEdge));
            assert(await sideways(page) <= 0, 'sideways scroll with the filtered map open');
            await shot(page, '1229-filter-' + width + '-' + theme);
            // This opening has no Lolland links. The current filters must reach its from/to request.
            const beforeOpening = props.length;
            await activate(page.locator('.prop-an-card[data-open="' + opening2h.start.slice(0, 13) + '"]'));
            await page.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected').textContent));
            assert.deepEqual(await rowKeys(page), []);
            assert.equal(await page.locator('.prop-an-map path.prop-an-edge').count(), 0);
            assert.equal(props.length, beforeOpening + 1);
            const range = new URLSearchParams(props[beforeOpening]);
            assert.equal(range.get('from'), opening2h.start);
            assert.equal(range.get('to'), opening2h.end);
            assert.equal(range.get('sort'), 'km');
            assert.equal(range.get('nodes'), picked);
            assert.deepEqual(errors, []);
          } finally { await ctx.close(); }
        });
      }
    }

    // #1419: a user whose only saved node is a room server sees the same
    // filtered maximum for both sort orders. Use actual server answers and
    // the real browser picker, including deep-link reload and manual search.
    const roomEdge = api.topEdges.find(e => e.from.name === 'E2E 1111 Lolland 4');
    assert(roomEdge && roomEdge.from.role === 'room', 'fixture room server has no long link');
    const room = roomEdge.from.publicKey;
    const roomParams = '?hours=168&nodes=' + room;
    const roomAnswer = await (await fetch(A.base + '/api/analytics/propagation' + roomParams)).json();
    const roomByKm = await (await fetch(A.base + '/api/analytics/propagation' + roomParams + '&sort=km')).json();
    assert.deepEqual(roomAnswer.longestLink, roomByKm.longestLink);
    assert.equal(roomAnswer.longestLink.from.publicKey, room);
    assert.equal(roomAnswer.longestLink.to.publicKey, roomEdge.to.publicKey);
    assert.equal(roomAnswer.longestLink.km, roomEdge.km);
    const status = '2 openings in the last 7 days · longest link within 700 km for selected nodes: ' + Math.round(roomAnswer.longestLink.km) + ' km';
    for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
      for (const theme of ['light', 'dark']) {
        await step(viewport.width + 'x' + viewport.height + ' ' + theme + ': room-only My Mesh, longest link, sort, search and reload', async () => {
          const touch = viewport.width === 375;
          const ctx = await newCtx({ viewport, touch, theme });
          try {
            await ctx.addInitScript(saved => localStorage.setItem('meshcore-my-nodes', JSON.stringify(saved)), [{ pubkey: room, name: roomEdge.from.name }]);
            const { page, errors, props } = await newPage(ctx);
            page.setDefaultTimeout(10000);
            const activate = (loc) => touch ? loc.tap() : loc.click();
            await page.goto(A.base + '/#/analytics?tab=propagation', { waitUntil: 'domcontentloaded' });
            await shown(page);
            await activate(page.locator('.prop-an-mine'));
            await page.waitForSelector('.prop-an-chip[data-key="' + room + '"]');
            await page.waitForFunction(text => document.querySelector('.prop-an-status').textContent === text, status);
            assert.deepEqual(await rowKeys(page), [ekey(roomEdge)]);
            assert.equal((await hashParams(page)).nodes, room);
            const sort = page.locator('.prop-an-sort');
            const sorted = page.waitForResponse(r => pathOf(r.url()) === '/api/analytics/propagation' && new URL(r.url()).searchParams.get('sort') === 'km');
            await sort.selectOption('km');
            await sorted;
            await shown(page);
            assert.equal(await page.textContent('.prop-an-status'), status);
            assert.deepEqual(await rowKeys(page), [ekey(roomEdge)]);
            assert.equal(props.length, 3, 'one request for My nodes and one for changing sort');
            await page.reload({ waitUntil: 'domcontentloaded' });
            await shown(page);
            assert.deepEqual(await rowKeys(page), [ekey(roomEdge)]);
            assert.equal((await hashParams(page)).nodes, room);
            assert.equal(await page.textContent('.prop-an-status'), status);
            assert.equal(await sort.inputValue(), 'km');
            await activate(page.locator('.prop-an-chip[data-key="' + room + '"]'));
            await shown(page);
            assert.equal((await hashParams(page)).nodes, undefined);
            await page.locator('.prop-an-search').fill('Lolland 4');
            await activate(page.locator('.prop-an-result[data-key="' + room + '"]'));
            await page.waitForFunction(text => document.querySelector('.prop-an-status').textContent === text, status);
            assert.deepEqual(await rowKeys(page), [ekey(roomEdge)]);
            assert.equal((await hashParams(page)).nodes, room);
            assert(await sideways(page) <= 0, 'sideways scroll with room server filter');
            assert.deepEqual(errors, []);
            await shot(page, '1419-room-' + viewport.width + '-' + theme);
          } finally { await ctx.close(); }
        });
      }
    }

    await step('#1419 persisted room_server while an opening is active: immediate whole-window summary, one range-only sort', async () => {
      const legacyEdge = api.topEdges.find(e => e.from.name === 'E2E 1111 Lolland 3');
      assert(legacyEdge && legacyEdge.from.role === 'room_server', 'legacy role does not qualify as a relay endpoint');
      const key = legacyEdge.from.publicKey;
      const directory = await (await fetch(A.base + '/api/nodes?role=room_server&geoFilter=0&search=' + encodeURIComponent(legacyEdge.from.name))).json();
      assert((directory.nodes || []).some(n => n.public_key === key && n.role === 'room_server'), 'legacy role is not returned by the literal role query');
      const full = await (await fetch(A.base + '/api/analytics/propagation?hours=168&nodes=' + key)).json();
      assert.equal(full.longestLink.from.publicKey, key);
      const expectedStatus = '2 openings in the last 7 days · longest link within 700 km for selected nodes: ' + Math.round(full.longestLink.km) + ' km';
      const ctx = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme: 'dark' });
      try {
        await ctx.addInitScript(saved => localStorage.setItem('meshcore-my-nodes', JSON.stringify(saved)), [{ pubkey: key, name: legacyEdge.from.name }]);
        const { page, props, errors } = await newPage(ctx);
        page.setDefaultTimeout(10000);
        const openingKey = opening1h.start.slice(0, 13);
        await page.goto(A.base + '/#/analytics?tab=propagation&popen=' + openingKey, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected')?.textContent || ''));
        const initial = props.length;
        await page.locator('.prop-an-mine').tap();
        await page.waitForFunction(text => document.querySelector('.prop-an-status').textContent === text, expectedStatus);
        await page.waitForFunction(want => {
          const rows = [...document.querySelectorAll('.prop-an-row')];
          return rows.length === 1 && rows[0].dataset.edge === want;
        }, ekey(legacyEdge));
        assert.equal((await hashParams(page)).popen, openingKey);
        assert.equal((await hashParams(page)).nodes, key);
        const filterCalls = props.slice(initial).map(p => new URLSearchParams(p));
        assert.equal(filterCalls.length, 2, 'one whole-window summary and one range');
        assert(filterCalls.every(p => p.get('nodes') === key));
        assert.equal(filterCalls.filter(p => p.get('hours') === '168').length, 1);
        assert.equal(filterCalls.filter(p => p.get('from') === opening1h.start && p.get('to') === opening1h.end).length, 1);
        const sorted = page.waitForResponse(r => pathOf(r.url()) === '/api/analytics/propagation' && new URL(r.url()).searchParams.get('sort') === 'km');
        await page.locator('.prop-an-sort').selectOption('km');
        await sorted;
        await page.waitForFunction(() => !document.querySelector('.prop-an-rows[aria-busy]'));
        assert.equal(props.length, initial + 3, 'sort changed the range only');
        assert.equal(new URLSearchParams(props[initial + 2]).get('from'), opening1h.start);
        assert.equal(await page.textContent('.prop-an-status'), expectedStatus);
        assert.deepEqual(await rowKeys(page), [ekey(legacyEdge)]);
        assert(await sideways(page) <= 0, 'sideways scroll with persisted legacy room server filter');
        assert.deepEqual(errors, []);
        await shot(page, '1419-legacy-room-opening');
      } finally { await ctx.close(); }
    });

    // #1412 review: links that are not loaded are not shown as an empty list.
    // The answers are the server's own, held back or replaced by a 500.
    for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
      await step(viewport.width + 'x' + viewport.height + ': a pending sort keeps the links, a failed opening shows no empty list', async () => {
        const touch = viewport.width === 375;
        const ctx = await newCtx({ viewport, touch });
        try {
          const { page, errors } = await newPage(ctx);
          page.setDefaultTimeout(10000);
          const held = [];
          let failOpening = false;
          await page.route((u) => u.pathname === '/api/analytics/propagation', async (route) => {
            const q = new URL(route.request().url()).searchParams;
            if (failOpening && q.get('from')) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"stub"}' });
            if (q.get('sort') === 'km' && !q.get('from')) await new Promise((resolve) => held.push(resolve));
            return route.continue();
          });
          const lists = () => page.evaluate(() => ({
            busy: !!document.querySelector('.prop-an[aria-busy]'),
            opacity: getComputedStyle(document.querySelector('.prop-an-rows')).opacity,
            empty: [...document.querySelectorAll('.prop-an-rows .prop-an-empty')].map((e) => e.textContent),
            buttons: [...document.querySelectorAll('.prop-an-list-btn')].map((b) => b.textContent),
            lines: document.querySelectorAll('.prop-an-map path.prop-an-edge').length,
            selected: document.querySelector('.prop-an-selected').textContent,
          }));
          await page.goto(A.base + '/#/analytics?tab=propagation&pmap=1', { waitUntil: 'domcontentloaded' });
          await shown(page);
          await page.waitForSelector('.prop-an-map path.prop-an-edge');
          const before = await lists(), keys = await rowKeys(page);
          assert(keys.length && before.lines, JSON.stringify(before));
          const sort = page.locator('.prop-an-sort');
          await sort.selectOption('km');
          await page.waitForSelector('.prop-an[aria-busy]');
          assert.deepEqual(await lists(), Object.assign({}, before, { busy: true, opacity: '0.6' }));
          assert.deepEqual(await rowKeys(page), keys);
          await shot(page, '1412-pending-' + viewport.width);
          for (let n = 0; !held.length && n < 100; n++) await page.waitForTimeout(50);
          held.shift()();
          await shown(page);
          assert.notDeepEqual(await rowKeys(page), keys, 'the answer was not drawn');
          assert.equal((await lists()).opacity, '1');
          // The opening loads, then fails for the other sort.
          const card = page.locator('.prop-an-card[data-open="' + opening2h.start.slice(0, 13) + '"]');
          await (touch ? card.tap() : card.click());
          await page.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected').textContent));
          failOpening = true;
          await sort.selectOption('packets');
          await page.waitForSelector('.prop-an-selected .prop-an-error');
          const failed = await lists();
          assert(failed.selected.startsWith('Could not load that opening.'), failed.selected);
          assert.deepEqual([failed.empty, failed.buttons, failed.lines], [['The links are not loaded.'], ['Openings', 'Suspect', 'Persistent'], 0]);
          assert(await sideways(page) <= 0, 'sideways scroll');
          await shot(page, '1412-failed-' + viewport.width);
          const clear = page.locator('.prop-an-clear');
          await (touch ? clear.tap() : clear.click());
          await page.waitForFunction((n) => document.querySelectorAll('.prop-an-row').length === n, keys.length);
          assert.deepEqual(await rowKeys(page), keys);
          assert.deepEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }

    // ── 3. Deep links ──
    await step('deep links: each key cold, all together, a round trip, unknown values dropped, another tab clears them', async () => {
      const ctx = await newCtx();
      const cold = async (q) => {
        const { page, errors, props, bodies } = await newPage(ctx);
        await page.goto(A.base + '/#/analytics?tab=propagation' + q, { waitUntil: 'domcontentloaded' });
        await shown(page);
        await page.waitForTimeout(300);
        return { page, errors, props, bodies };
      };
      let r = await cold('&pwin=24h');
      assert.equal(await r.page.getAttribute('.prop-an-win-btn[data-win="24h"]', 'aria-pressed'), 'true');
      assert.equal(await r.page.locator('.prop-an-card').count(), 1);
      assert.deepEqual(r.props, ['?hours=24']);
      await r.page.close();
      r = await cold('&popen=' + opening1h.start.slice(0, 13));
      await r.page.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected').textContent));
      assert.equal(r.props.length, 2);
      assert(/Lolland/.test((await rowNames(r.page)).join(' ')) && !/West/.test((await rowNames(r.page)).join(' ')));
      await r.page.close();
      r = await cold('&plist=persistent');
      assert.equal(await r.page.getAttribute('.prop-an-list-btn[data-list="persistent"]', 'aria-pressed'), 'true');
      assert.deepEqual(await rowKeys(r.page), [persistentKey]);
      await r.page.close();
      r = await cold('&pedge=' + persistentKey);
      assert.equal(await r.page.locator('.prop-an-map path.prop-an-edge-selected.prop-an-edge-persistent').count(), 1);
      await r.page.close();
      r = await cold('&pnoise=hide');
      assert(await r.page.isChecked('.prop-an-noise-input'));
      assert.equal(await r.page.locator('.prop-an-row .prop-an-badge-suspect').count(), 0);
      await r.page.close();
      // All together, and the round trip: a URL built by clicks reloads to the same state.
      const all = '&pwin=14d&popen=' + opening2h.start.slice(0, 13) + '&plist=top&pedge=' + westKeys[0] + '&pnoise=hide';
      r = await cold(all);
      await r.page.waitForSelector('.prop-an-map path.prop-an-edge-selected');
      const before = { h: await hashParams(r.page), rows: await rowKeys(r.page), sel: await r.page.getAttribute('.prop-an-row.selected', 'data-edge') };
      assert.equal(before.h.pwin, '14d');
      assert.equal(before.sel, westKeys[0]);
      await r.page.click('.prop-an-list-btn[data-list="suspect"]');
      await r.page.click('.prop-an-win-btn[data-win="72h"]');
      await shown(r.page);
      await r.page.click('.prop-an-card[data-open="' + opening2h.start.slice(0, 13) + '"]');
      await r.page.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected').textContent));
      const url = r.page.url();
      const h1 = await hashParams(r.page);
      const rows1 = await rowKeys(r.page);
      await r.page.close();
      const { page: p2 } = await newPage(ctx);
      await p2.goto(url, { waitUntil: 'domcontentloaded' });
      await shown(p2);
      await p2.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected').textContent));
      assert.deepEqual(await hashParams(p2), h1);
      assert.deepEqual(await rowKeys(p2), rows1);
      // Another tab drops every p* key: once with an opening selected, once
      // with every other key in the URL.
      assert((await hashParams(p2)).popen);
      await p2.click('.tab-btn[data-tab="overview"]');
      let h2 = await hashParams(p2);
      P_KEYS.forEach((k) => assert.equal(h2[k], undefined, k + ' survived the tab switch'));
      await p2.close();
      r = await cold('&pwin=14d&plist=persistent&pedge=' + persistentKey + '&pnoise=hide&pmap=1');
      await r.page.waitForSelector('.prop-an-map path.prop-an-edge-selected');
      const hAll = await hashParams(r.page);
      ['pwin', 'plist', 'pedge', 'pnoise', 'pmap'].forEach((k) => assert(hAll[k], k + ' not in the URL before the switch'));
      await r.page.click('.tab-btn[data-tab="overview"]');
      h2 = await hashParams(r.page);
      P_KEYS.forEach((k) => assert.equal(h2[k], undefined, k + ' survived the tab switch'));
      await r.page.close();
      // Unknown values are dropped.
      r = await cold('&pwin=1y&popen=2020-01-01T00&plist=%22%3E%3Cimg&pedge=' + 'ab'.repeat(64) + '-x&pnoise=x&pmap=yes');
      const h3 = await hashParams(r.page);
      P_KEYS.forEach((k) => assert.equal(h3[k], undefined, k + ' kept: ' + h3[k]));
      assert.deepEqual(r.props, ['?hours=168']);
      assert.deepEqual(r.errors, []);
      await ctx.close();
    });

    // ── 4. Phone ──
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': cold start, real taps, map closed by default, swipe scrolls past the open map', async () => {
        const ctx = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme });
        const { page, errors, props, bodies } = await newPage(ctx);
        const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
        await page.goto(A.base + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
        await tap('[data-bottom-nav-tab="more"]');
        await tap('[data-bottom-nav-more-route="analytics"]');
        await page.waitForSelector('.tab-btn[data-tab="propagation"]', { timeout: 15000 });
        await tap('.tab-btn[data-tab="propagation"]', 24);
        await shown(page);
        assert.equal(await page.isVisible('.prop-an-map'), false, 'the map is open on a phone');
        assert.equal(await page.isVisible('.prop-an-map-toggle'), true);
        assert(await sideways(page) <= 0, 'sideways scroll');
        // Every tap target in the tab is at least 44 px tall.
        const small = await page.$$eval('.prop-an button, .prop-an a, .prop-an-noise, .prop-an-how-sum', (els) => els
          .filter((e) => e.getClientRects().length).map((e) => [e.className, Math.round(e.getBoundingClientRect().height)]).filter(([, hgt]) => hgt < 44));
        assert.deepEqual(small, []);
        await shot(page, 'phone-' + theme + '-start');
        await tap('.prop-an-win-btn[data-win="14d"]');
        await shown(page);
        await tap('.prop-an-card[data-open="' + opening2h.start.slice(0, 13) + '"]');
        await page.waitForFunction(() => /Showing the links heard/.test(document.querySelector('.prop-an-selected').textContent));
        assert.equal(props.filter((q) => q.startsWith('?from=')).length, 1);
        await tap('.prop-an-map-toggle');
        await page.waitForSelector('.prop-an-map .leaflet-interactive.prop-an-edge', { timeout: 15000 });
        assert.equal(Math.round((await page.locator('.prop-an-map').boundingBox()).height), 260);
        assert.equal((await hashParams(page)).pmap, '1');
        assert.equal(await page.$eval('.prop-an-map', (m) => m.classList.contains('leaflet-grab')), false, 'one finger drags the map');
        await tap('.prop-an-row[data-edge="' + westKeys[1] + '"] .prop-an-show');
        await page.waitForSelector('.prop-an-map path.prop-an-edge-selected');
        await page.waitForTimeout(600);
        await shot(page, 'phone-' + theme + '-map');
        // A one-finger swipe that starts on the map scrolls the page; the map does not pan.
        const box = await page.locator('.prop-an-map').boundingBox();
        const scrollOf = () => page.evaluate(() => { let s = window.scrollY; for (let n = document.querySelector('.prop-an-map'); n; n = n.parentElement) s += n.scrollTop; return s; });
        const centre = () => page.evaluate(() => { const t = document.querySelector('.prop-an-map .leaflet-map-pane'); return t ? t.style.transform : ''; });
        const s0 = await scrollOf(), c0 = await centre();
        const cdp = await ctx.newCDPSession(page);
        const x = box.x + box.width / 2, y0 = box.y + box.height * 0.75;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
        for (let i = 1; i <= 10; i++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 - i * 12 }] });
          await page.waitForTimeout(16);
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(500);
        assert((await scrollOf()) > s0 + 20, 'the page did not scroll past the map: ' + s0 + ' → ' + await scrollOf());
        assert.equal(await centre(), c0, 'the map panned');
        assert(await sideways(page) <= 0, 'sideways scroll with the map open');
        // A node link opens the node page.
        const nodeKey = westKeys[1].split('-')[0];
        await tap('.prop-an-row[data-edge="' + westKeys[1] + '"] a.prop-an-end[href="#/nodes/' + nodeKey + '"]');
        await page.waitForFunction((k) => location.hash.startsWith('#/nodes/' + k), nodeKey, { timeout: 10000 });
        await noHidden(page, bodies, 'phone ' + theme);
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }

    // ── 5. Empty state ──
    await step('empty state on the plain fixture: no openings, no long links, no errors', async () => {
      const ctx = await newCtx();
      const { page, errors } = await newPage(ctx);
      await page.goto(B.base + '/#/analytics?tab=propagation', { waitUntil: 'domcontentloaded' });
      await shown(page);
      assert.equal(await page.textContent('.prop-an-status'), 'No openings in the last 7 days · no long links within 700 km in this window');
      assert.equal(await page.textContent('.prop-an-no-openings'), 'No opening periods in this window.');
      assert.equal(await page.textContent('.prop-an-no-links'), 'No long links in this window.');
      assert.equal(await page.locator('.prop-an-bar-lifted').count(), 0);
      await shot(page, 'empty');
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    // ── 7. History (#1258) ──
    await step('history (#1258): 30 days served and offered; "Loading history… (N of 30 days)" while the walk runs; 14 days on B', async () => {
      const full = await (await fetch(A.base + '/api/analytics/propagation?hours=720')).json();
      assert.equal(full.hours, 720);
      assert.equal(full.rules.maxHours, 720);
      assert.deepEqual(full.history, { loading: false, daysLoaded: 30, days: 30 });
      assert.equal((await (await fetch(A.base + '/api/analytics/propagation?hours=336')).json()).hours, 336, 'an old client');
      assert.equal((await (await fetch(A.base + '/api/analytics/propagation?hours=5000')).json()).hours, 720);

      const ctx = await newCtx();
      const { page, errors, props } = await newPage(ctx);
      const isProp = (u) => u.pathname === '/api/analytics/propagation';
      const walking = async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        body.history = { loading: true, daysLoaded: 12, days: 30 };
        await route.fulfill({ response: res, json: body });
      };
      await page.route(isProp, walking);
      await page.goto(A.base + '/#/analytics?tab=propagation', { waitUntil: 'domcontentloaded' });
      await shown(page);
      assert.equal(await page.textContent('.prop-an-status'), 'Loading history… (12 of 30 days)');
      assert.equal(await page.isVisible('.prop-an-caveat'), false);
      await shot(page, 'history-loading');
      await page.unroute(isProp, walking);
      const offered = await page.$$eval('.prop-an-win-btn', (bs) => bs.filter((b) => !b.hidden).map((b) => b.getAttribute('data-win')));
      assert.deepEqual(offered, ['24h', '72h', '7d', '14d', '30d']);
      // #1298 review F2: wait for the hours=720 answer drawn, not for "30
      // days", which the loading text "(12 of 30 days)" already contains.
      const answered = page.waitForResponse((res) => isProp(new URL(res.url())) && new URL(res.url()).searchParams.get('hours') === '720');
      await page.click('.prop-an-win-btn[data-win="30d"]');
      await answered;
      await page.waitForFunction(() => {
        const t = document.querySelector('.prop-an-status').textContent;
        return !/Loading/.test(t) && /in the last 30 days/.test(t);
      });
      assert.equal(await page.getAttribute('.prop-an-win-btn[data-win="30d"]', 'aria-pressed'), 'true');
      assert.equal(await page.textContent('.prop-an-status'), '2 openings in the last 30 days · longest link within 700 km: 397 km');
      assert(/^Long links per hour, 720 hours/.test(await page.getAttribute('.prop-an-svg', 'aria-label')));
      assert.equal((await hashParams(page)).pwin, '30d');
      assert.deepEqual(props, ['?hours=168', '?hours=720']);
      await shot(page, 'history-30d');
      assert.deepEqual(errors, []);

      const b = await newPage(ctx);
      await b.page.goto(B.base + '/#/analytics?tab=propagation', { waitUntil: 'domcontentloaded' });
      await shown(b.page);
      const offeredB = await b.page.$$eval('.prop-an-win-btn', (bs) => bs.filter((x) => !x.hidden).map((x) => x.getAttribute('data-win')));
      assert.deepEqual(offeredB, ['24h', '72h', '7d', '14d']);
      assert.equal((await (await fetch(B.base + '/api/analytics/propagation?hours=720')).json()).hours, 336);
      assert.deepEqual(b.errors, []);
      await ctx.close();
    });

    // ── 6. axe ──
    await step('axe: the CI ruleset on the drawn tab, 1200x900 and 375x812, light and dark', async () => {
      const { AxeBuilder } = require('@axe-core/playwright');
      const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
      const found = [];
      for (const vp of [{ width: 1200, height: 900, rules: RULES_DESKTOP, touch: false }, { width: 375, height: 812, rules: RULES_MOBILE, touch: true }]) {
        for (const theme of ['light', 'dark']) {
          const ctx = await newCtx({ viewport: { width: vp.width, height: vp.height }, theme, touch: vp.touch });
          const { page, errors } = await newPage(ctx);
          await page.goto(A.base + '/#/analytics?tab=propagation&pmap=1', { waitUntil: 'domcontentloaded' });
          await shown(page);
          await page.click('.prop-an-how-sum');
          await page.waitForTimeout(500);
          const r = await new AxeBuilder({ page }).include('.prop-an').withRules(vp.rules).analyze();
          r.violations.forEach((v) => found.push(vp.width + ' ' + theme + ' ' + v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')));
          assert.deepEqual(errors, []);
          await ctx.close();
        }
      }
      assert(found.length === 0, found.join(' | '));
    });
  } finally {
    await browser.close();
    await stop(A.child);
    await stop(B.child);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
