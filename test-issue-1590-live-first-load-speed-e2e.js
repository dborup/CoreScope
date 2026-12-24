/**
 * E2E (#1590): the first page load of Live starts at the replay speed last
 * chosen with the Speed button (the #771 'live-vcr-speed' setting), not at
 * 1x. Before #1590 a reload showed and played 1x, while Nodes → Live showed
 * the saved speed (#1577).
 *
 * At 1280x800 (click, mouse drag) and 375x560 (tap, touch):
 *   - press Speed up to 8x, reload: the Speed button says 8x;
 *   - scrub on the timeline: the replay plays at 8x (16 packets 1 s apart
 *     are played in well under the 15 s they take at 1x);
 *   - Rewind: plays at 1x, as it always has (#1502 F6), and says 1x.
 *
 * /api/packets?…since=… is answered by a stand-in with the #1502 paging, so
 * the suite needs no data in the DB.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1590-live-first-load-speed-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
let browser;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const N = 16, GAP = 1000;
function makeRows(t0, tag, idBase) {
  const rows = [];
  for (let i = 0; i < N; i++) {
    const ts = new Date(t0 + i * GAP).toISOString();
    const hash = (tag + String(i).padStart(5, '0')).padEnd(16, 'c');
    rows.push({ id: idBase + i, hash, raw_hex: '15000102030405060708090a0b0c0d0e0f', timestamp: ts, first_seen: ts, path_json: '[]',
      payload_type: 5, decoded_json: JSON.stringify({ type: 'GRP_TXT', channel: '#e2e', text: 'speed ' + i }), observation_count: 1,
      observations: [{ id: i, observer_id: 'obs-1590', observer_name: 'E2E-1590', timestamp: ts, snr: 5, rssi: -90, path_json: '[]' }] });
  }
  return rows;
}
// The #1502 page: ascending ids after afterId, at most `limit`.
function serve(rows, url) {
  const q = new URL(url).searchParams;
  const after = Number(q.get('afterId') || 0);
  const page = rows.filter((r) => r.id > after).slice(0, Number(q.get('limit')));
  return { packets: page, total: page.length, limit: Number(q.get('limit')), offset: 0 };
}

// Feed cards added in REPLAY from now on: [hash, ms since the watch began].
function watchFeed(page) {
  return page.evaluate(() => {
    if (window.__obs1590) window.__obs1590.disconnect(); // one watch at a time
    window.__fed1590 = [];
    const t0 = performance.now();
    const feed = document.querySelector('#liveFeed .panel-content') || document.getElementById('liveFeed');
    window.__obs1590 = new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.getAttribute('data-hash') && window._liveVCR().mode === 'REPLAY') {
          window.__fed1590.push([n.getAttribute('data-hash'), performance.now() - t0]);
        }
      }
    });
    window.__obs1590.observe(feed, { childList: true, subtree: true });
  });
}
const speedState = (page) => page.evaluate(() => ({ speed: window._liveVCR().speed, label: document.getElementById('vcrSpeedBtn').textContent,
  aria: document.getElementById('vcrSpeedBtn').getAttribute('aria-label') }));

async function waitLive(page) {
  await page.waitForSelector('.live-page', { timeout: 15000 });
  await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrSpeedBtn') && document.getElementById('vcrTimeline'), null, { timeout: 15000 });
  await page.waitForTimeout(800);
}

// Every packet once, in order; the span from the first card to the last.
function played(fed, rows) {
  const hashes = fed.map((f) => f[0]).filter((h) => rows.some((r) => r.hash === h));
  assert(hashes.join() === rows.map((r) => r.hash).join(), `every packet once, in order: ${hashes.length}/${rows.length}`);
  const times = fed.filter((f) => rows.some((r) => r.hash === f[0])).map((f) => f[1]);
  return times[times.length - 1] - times[0];
}

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    const size = `${vp.width}x${vp.height}`;
    await test(`${size}: after choosing 8x and a reload, Speed says 8x, a scrub plays at 8x, Rewind at 1x`, async () => {
      const touch = vp.width < 500;
      const ctx = await browser.newContext({ viewport: vp, isMobile: touch, hasTouch: touch });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
      const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
      await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
      await waitLive(page);
      await page.evaluate(() => localStorage.removeItem('live-vcr-speed'));
      const first = await speedState(page);
      for (let i = 0; i < 6 && (await speedState(page)).label !== '8x'; i++) await press('#vcrSpeedBtn');
      const chosen = await speedState(page);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitLive(page);
      const reloaded = await speedState(page);

      const now = await page.evaluate(() => Date.now());
      const scrubRows = makeRows(now - 20 * 60000, '15901', 9100000);
      const rewindRows = makeRows(now - 10 * 60000, '15902', 9200000);
      let rows = scrubRows;
      await page.route(/\/api\/packets\?.*since=/, (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(serve(rows, route.request().url())) }));

      // Scrub: a real mouse drag or tap on the timeline.
      await watchFeed(page);
      const box = await page.locator('#vcrTimeline').boundingBox();
      const x = box.x + box.width * 0.6, y = box.y + box.height / 2;
      if (touch) await page.tap('#vcrTimeline', { position: { x: box.width * 0.6, y: box.height / 2 } });
      else { await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 5, y); await page.mouse.up(); }
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
      const scrubbing = await speedState(page);
      await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 30000 });
      const scrubSpan = played(await page.evaluate(() => window.__fed1590.slice()), scrubRows);

      // Rewind: always 1x (#1502 F6).
      rows = rewindRows;
      await watchFeed(page);
      await press('#vcrRewindBtn');
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY' && window.__fed1590.length >= 4, null, { timeout: 15000 });
      const rewinding = await speedState(page);
      const fed4 = await page.evaluate(() => window.__fed1590.slice(0, 4).map((f) => f[1]));
      await ctx.close();
      console.log(`     ${size}: scrub ${N} packets in ${Math.round(scrubSpan)} ms; Rewind 4 packets in ${Math.round(fed4[3] - fed4[0])} ms`);

      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(first.speed === 1 && first.label === '1x', 'with nothing saved, Live starts at 1x: ' + JSON.stringify(first));
      assert(chosen.speed === 8 && chosen.label === '8x', 'precondition: Speed pressed up to 8x: ' + JSON.stringify(chosen));
      assert(reloaded.speed === 8 && reloaded.label === '8x' && reloaded.aria === 'Speed 8x', 'after the reload, Speed is the last choice: ' + JSON.stringify(reloaded));
      assert(scrubbing.speed === 8 && scrubbing.label === '8x', 'the scrub replays at 8x: ' + JSON.stringify(scrubbing));
      // 15 gaps of 1 s: 15 s at 1x, about 1.9 s at 8x.
      assert(scrubSpan < 6000, `the scrub played its ${N} packets at 8x: ${Math.round(scrubSpan)} ms`);
      assert(rewinding.speed === 1 && rewinding.label === '1x', 'Rewind plays at 1x: ' + JSON.stringify(rewinding));
      // 3 gaps of 1 s at 1x: about 3 s (it would be 0.4 s at 8x).
      assert(fed4[3] - fed4[0] > 2000, `Rewind plays at 1x: 4 packets in ${Math.round(fed4[3] - fed4[0])} ms`);
    });
  }
  await browser.close();
  console.log(`\n#1590 Live first-load speed: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
