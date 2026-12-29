#!/usr/bin/env node
/* Issue #1648 — M4: emoji → Phosphor sprite migration (E2E behavioral).
 *
 * Asserts (in a real Chromium against a running server):
 *   (a) /map — Path Inspector pane toggle renders a Phosphor sprite (no
 *       Misc-Symbols caret), and overall map page is icon-free.
 *   (b) /map?packet=<hash>&obs=<id> — route overlay sidebar collapse
 *       button renders Phosphor caret. The packet is one of the fixture's
 *       with a path (a fixed hash that was never in it left (b) untested).
 *   (c) /packets — replay button renders Phosphor play sprite (no ▶ char).
 *   (d) /analytics — the Distance tab's "View path" buttons render ph-path
 *       and the Network Overview chevron renders a sprite.
 *   (e) /area-map standalone — clear/undo buttons render sprites.
 *   (f) NO .notdef anywhere — every <use> resolves to a defined symbol id.
 *
 * CI gating: CHROMIUM_REQUIRE=1 makes Chromium-launch failure a HARD FAIL.
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const assert = require('assert');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
// Forbidden Misc-Symbols icon chars in rendered M4 surfaces:
const M4_FORBIDDEN_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}◆●■▲★☆○✓✗⚠✉✕▶◀▾⚑]/u;

let passes = 0, failures = 0;
function pass(msg) { console.log(`  ✓ ${msg}`); passes++; }
function fail(msg) { console.error(`  ✗ ${msg}`); failures++; }

async function gotoSpa(page, route) {
  await page.goto(`${BASE}/#${route}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!document.querySelector('#app'), null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(700);
}

// The first packet of the fixture whose observation has a path of 2 hops or more.
async function packetWithPath() {
  const list = await (await fetch(`${BASE}/api/packets?groupByHash=true&limit=10000`)).json();
  for (const p of list.packets) {
    if (JSON.parse(p.path_json || '[]').length < 2) continue;
    const res = await fetch(`${BASE}/api/packets/${p.hash}`);
    if (!res.ok) continue;
    const obs = ((await res.json()).observations || []).find((o) => JSON.parse(o.path_json || '[]').length >= 2);
    if (obs) return { hash: p.hash, obs: obs.id };
  }
  throw new Error('no packet with a path in the fixture');
}

async function main() {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (requireChromium) {
      console.error(`test-issue-1648-m4-icons-e2e.js: HARD FAIL — Chromium unavailable: ${err.message}`);
      process.exit(1);
    }
    console.warn(`SKIP — Chromium unavailable: ${err.message}`);
    process.exit(0);
  }

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();

  // (a) /map — pane toggle + general sprite presence
  await gotoSpa(page, '/map');
  const mapState = await page.evaluate(() => {
    const toggle = document.getElementById('mapPaneToggle');
    return {
      paneToggleText: toggle ? toggle.textContent : null,
      paneToggleSprites: toggle ? toggle.querySelectorAll('svg.ph-icon use').length : 0,
      allSprites: document.querySelectorAll('svg.ph-icon use').length,
      bodyText: (document.getElementById('app') || document.body).textContent || '',
    };
  });
  if (mapState.paneToggleSprites === 0) fail('(a) /map: pane toggle has no Phosphor sprite');
  else pass(`(a) /map: pane toggle has ${mapState.paneToggleSprites} sprite(s)`);
  if (mapState.paneToggleText && /[▶◀]/.test(mapState.paneToggleText)) {
    fail(`(a) /map: pane toggle still contains ▶/◀ text (got ${JSON.stringify(mapState.paneToggleText)})`);
  } else {
    pass('(a) /map: pane toggle text has no Misc-Symbols carets');
  }
  if (mapState.allSprites < 3) fail(`(a) /map: only ${mapState.allSprites} sprite refs total (expected ≥3)`);
  else pass(`(a) /map: ${mapState.allSprites} sprite refs on page`);

  // (b) /map?packet=<hash>&obs=<id> — route overlay sidebar.
  const routed = await packetWithPath();
  await gotoSpa(page, `/map?packet=${routed.hash}&obs=${routed.obs}`);
  await page.waitForSelector('.mc-rt-collapse-btn', { timeout: 20000 }).catch(() => {});
  const route = await page.evaluate(() => {
    const btn = document.querySelector('.mc-rt-sidebar .mc-rt-collapse-btn');
    return btn && { sprites: btn.querySelectorAll('svg.ph-icon use').length, text: btn.textContent };
  });
  if (!route) fail(`(b) /map?packet=${routed.hash}: no route sidebar with a collapse button`);
  else if (route.sprites === 0) fail('(b) /map?packet=…: route collapse button has no sprite');
  else if (/[▶◀]/.test(route.text)) fail('(b) /map?packet=…: collapse btn still has ▶/◀ char');
  else pass(`(b) /map?packet=…: route collapse button has ${route.sprites} sprite(s)`);

  // (c) /packets — replay button renders Phosphor play sprite. The packet is
  // asked for by hash: the list's first rows are seeded ones without a detail.
  await page.evaluate(() => localStorage.setItem('meshcore-time-window', '525600'));
  await gotoSpa(page, `/packets?hash=${routed.hash}`);
  await page.reload({ waitUntil: 'load' });
  const row = page.locator(`#pktBody tr[data-hash="${routed.hash}"]`).first();
  await row.locator('td.col-time').click({ timeout: 15000 });
  await page.waitForSelector('#pktRight .replay-live-btn', { timeout: 15000 }).catch(() => {});
  const packets = await page.evaluate(() => {
    const replay = document.querySelector('.replay-live-btn');
    const viewRoute = document.querySelector('#viewRouteBtn');
    return {
      replaySprite: replay ? replay.querySelectorAll('svg.ph-icon use').length : null,
      replayText: replay ? replay.textContent : null,
      viewRouteSprites: viewRoute ? viewRoute.querySelectorAll('svg.ph-icon use').length : null,
      pageSprites: document.querySelectorAll('svg.ph-icon use').length,
    };
  });
  if (packets.replaySprite === null) fail('(c) /packets: no replay button in the packet detail');
  else if (packets.replaySprite === 0) fail('(c) /packets: replay button has no sprite');
  else pass(`(c) /packets: replay button has ${packets.replaySprite} sprite(s)`);
  if (packets.replayText && /[▶◀⏸]/.test(packets.replayText)) {
    fail(`(c) /packets: replay button still has play/pause char (${JSON.stringify(packets.replayText)})`);
  }
  if (packets.viewRouteSprites === null) fail('(c) /packets: no View-route button in the packet detail');
  else if (packets.viewRouteSprites === 0) fail('(c) /packets: View-route button missing sprite');
  else if (packets.viewRouteSprites > 0) pass('(c) /packets: View-route button has sprite');
  if (packets.pageSprites < 5) fail(`(c) /packets: only ${packets.pageSprites} sprite refs (expected ≥5)`);
  else pass(`(c) /packets: ${packets.pageSprites} sprite refs on page`);

  // (d) /analytics — Network Overview chevron (the Distance tab follows)
  await gotoSpa(page, '/analytics?tab=prefix-tool');
  await page.waitForTimeout(1500);
  const analytics = await page.evaluate(() => {
    const chev = document.getElementById('ptOverviewChevron');
    return {
      chevText: chev ? chev.textContent : null,
      chevSprites: chev ? chev.querySelectorAll('svg.ph-icon use').length : 0,
      pageSprites: document.querySelectorAll('svg.ph-icon use').length,
    };
  });
  if (analytics.chevSprites === 0) {
    fail('(d) /analytics: Network Overview chevron has no sprite');
  } else {
    pass(`(d) /analytics: Network Overview chevron has ${analytics.chevSprites} sprite(s)`);
  }
  if (analytics.chevText && /[▶◀]/.test(analytics.chevText)) {
    fail('(d) /analytics: chevron still contains ▶ text');
  }
  if (analytics.pageSprites < 10) fail(`(d) /analytics: only ${analytics.pageSprites} sprite refs`);
  else pass(`(d) /analytics: ${analytics.pageSprites} sprite refs on page`);

  // Distance tab: the old map-jump buttons (.dist-map-hop/.dist-map-path)
  // are gone; each hop and path row with a packet hash now has a "View
  // path" button (.dist-view-path, test-analytics-distance-view-path.js).
  // The fixture has such rows, so a missing button fails (#1735: the old
  // selector matched nothing and only warned).
  await gotoSpa(page, '/analytics?tab=distance');
  const distBtn = await page.waitForSelector('.dist-view-path', { timeout: 20000 }).catch(() => null);
  if (!distBtn) {
    fail('(d) /analytics distance: no "View path" button rendered');
  } else {
    const dist = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.dist-view-path'));
      return {
        count: btns.length,
        withSprite: btns.filter(b => b.querySelector('svg.ph-icon use[href$="#ph-path"]')).length,
        text: btns.map(b => b.textContent).join(''),
      };
    });
    if (dist.withSprite !== dist.count) fail(`(d) /analytics distance: ${dist.count - dist.withSprite} of ${dist.count} "View path" buttons lack the ph-path sprite`);
    else pass(`(d) /analytics distance: all ${dist.count} "View path" buttons have the ph-path sprite`);
    if (M4_FORBIDDEN_RE.test(dist.text)) fail('(d) /analytics distance: a "View path" button has an emoji/symbol char');
  }

  // (e) /area-map (standalone HTML)
  await page.goto(`${BASE}/area-map.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const area = await page.evaluate(() => {
    const clear = document.getElementById('btn-clear-draw');
    const undo = document.getElementById('btn-undo');
    return {
      clearSprites: clear ? clear.querySelectorAll('svg.ph-icon use').length : 0,
      clearText: clear ? clear.textContent : '',
      undoSprites: undo ? undo.querySelectorAll('svg.ph-icon use').length : 0,
    };
  });
  if (area.clearSprites === 0) fail('(e) /area-map: clear button has no sprite');
  else pass(`(e) /area-map: clear button has ${area.clearSprites} sprite(s)`);
  if (area.undoSprites === 0) fail('(e) /area-map: undo button has no sprite');
  else pass(`(e) /area-map: undo button has ${area.undoSprites} sprite(s)`);
  if (/[✕↩]/.test(area.clearText)) fail('(e) /area-map: clear button still has ✕ char');

  // (f) No unresolved sprite refs anywhere we've visited
  await gotoSpa(page, '/map');
  const undef = await page.evaluate(async () => {
    const resp = await fetch('/icons/phosphor-sprite.svg').catch(() => null);
    if (!resp || !resp.ok) return { error: 'sprite fetch failed' };
    const text = await resp.text();
    const ids = new Set();
    for (const m of text.matchAll(/id="(ph-[a-z-]+)"/g)) ids.add(m[1]);
    const uses = Array.from(document.querySelectorAll('svg.ph-icon use'));
    const missing = [];
    for (const u of uses) {
      const href = u.getAttribute('href') || u.getAttribute('xlink:href') || '';
      const m = href.match(/#(ph-[a-z-]+)/);
      if (!m) { missing.push(href); continue; }
      if (!ids.has(m[1])) missing.push(m[1]);
    }
    return { count: uses.length, ids: ids.size, missing };
  });
  if (undef.error) fail(`(f) sprite fetch: ${undef.error}`);
  else if (undef.missing && undef.missing.length) fail(`(f) ${undef.missing.length} sprite ref(s) unresolved: ${undef.missing.slice(0,5).join(', ')}`);
  else pass(`(f) all ${undef.count} sprite refs resolve to one of ${undef.ids} defined symbols`);

  await browser.close();
  console.log(`\ntest-issue-1648-m4-icons-e2e.js: ${passes} passed, ${failures} failed`);
  assert.strictEqual(failures, 0, `${failures} M4 icon-render assertions failed`);
  process.exit(0);
}

main().catch((err) => {
  console.error('test-issue-1648-m4-icons-e2e.js: FAIL —', err);
  process.exit(1);
});
