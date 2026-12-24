/**
 * E2E (#1518): the replay controls during a Live replay of more than one page.
 *
 * /api/packets?…since=… is answered by a stand-in for the server with the
 * #1502 paging (ascending id order, afterId, limit, maxObservations): 200
 * packets 40 ms apart, so the replay loads a first page of 50 and a second
 * page with the rest. The replay starts from a scrub at 2x; every control
 * under test is pressed with a real tap (375x560, touch) or click (1280x800).
 *
 * Covered, at both sizes:
 *   - Speed during the replay (after the first page has played): the replay
 *     goes on at the new speed from the next packet; the feed shows every
 *     packet once, in order (no packet again from the start);
 *   - Pause, then Play: Pause stops the feed; Play goes on in REPLAY (not
 *     LIVE) from the next packet, and the feed shows every packet once, in
 *     order;
 *   - Pause, then LIVE: LIVE stays its own button and ends the replay;
 *   - Pause, leave for Nodes and come back (real taps on the nav): Pause/Play
 *     twice goes LIVE each time and plays nothing of the old replay (review
 *     F1: destroy() reset replayGen, so the second Play took the old replay
 *     up again).
 *   - #1577: Rewind whose first page is held, then Speed to 4x, leave for
 *     Nodes and come back (real taps on the nav): the Speed button shows the
 *     4x chosen last; a new Rewind plays only its own page, and the old
 *     visit's first page, answered after the new Rewind was pressed, plays
 *     nothing (destroy() set replayGen back to 0, so the old page passed the
 *     new visit's check).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1518-live-replay-controls-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const N = 200, OBS = 2, FIRST_PAGE = 50;
function makeRows(t0, { n = N, tag = '15180', idBase = 8000000 } = {}) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const ts = new Date(t0 + i * 40).toISOString();
    const hash = (tag + String(i).padStart(5, '0')).padEnd(16, 'b');
    const observations = [];
    for (let j = 0; j < OBS; j++) {
      observations.push({ id: i * 10 + j, observer_id: 'obs-1518-' + j, observer_name: 'E2E-1518-' + j, timestamp: ts, snr: 5, rssi: -90, path_json: '[]' });
    }
    rows.push({ id: idBase + i, hash, raw_hex: '15000102030405060708090a0b0c0d0e0f', timestamp: ts, first_seen: ts, path_json: '[]',
      payload_type: 5, decoded_json: JSON.stringify({ type: 'GRP_TXT', channel: '#e2e', text: 'replay ' + i }), observation_count: OBS, observations });
  }
  return rows;
}

// The #1502 page: ascending ids after afterId, at most `limit`, ended before
// the packet that would pass maxObservations.
function serve(rows, url) {
  const q = new URL(url).searchParams;
  const after = Number(q.get('afterId') || 0);
  const maxObs = Number(q.get('maxObservations') || 0);
  const page = rows.filter((r) => r.id > after).slice(0, Number(q.get('limit')));
  const out = { packets: page, total: page.length, limit: Number(q.get('limit')), offset: 0 };
  let sum = 0;
  for (let i = 0; maxObs && i < page.length; i++) {
    sum += page[i].observations.length;
    if (sum > maxObs && i > 0) { out.packets = page.slice(0, i); out.truncated = true; break; }
  }
  return out;
}

let browser;

// Every feed card added in REPLAY mode from now on, by hash, in window[name].
function watchFeed(page, name) {
  return page.evaluate((name) => {
    window[name] = [];
    const feed = document.querySelector('#liveFeed .panel-content') || document.getElementById('liveFeed');
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.getAttribute('data-hash') && window._liveVCR().mode === 'REPLAY') window[name].push(n.getAttribute('data-hash'));
      }
    }).observe(feed, { childList: true, subtree: true });
  }, name);
}

// To Nodes and back to Live with the nav a user has at this size.
async function leaveAndComeBack(page, vp) {
  if (vp.width < 500) {
    await page.tap('[data-bottom-nav-tab="more"]');
    await page.tap('[data-bottom-nav-more-route="nodes"]');
  } else {
    await page.click('.top-nav .nav-link[data-route="nodes"]');
  }
  await page.waitForFunction(() => location.hash.startsWith('#/nodes') && !document.querySelector('.live-page'), null, { timeout: 15000 });
  if (vp.width < 500) await page.tap('[data-bottom-nav-tab="live"]');
  else await page.click('.top-nav .nav-link[data-route="live"]');
  await page.waitForSelector('.live-page', { timeout: 15000 });
  await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrPauseBtn'), null, { timeout: 15000 });
  await page.waitForTimeout(800);
}

async function openReplay(vp) {
  const touch = vp.width < 500;
  const ctx = await browser.newContext({ viewport: vp, isMobile: touch, hasTouch: touch });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
  await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.live-page', { timeout: 15000 });
  await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 15000 });
  await page.waitForTimeout(800);
  const now = await page.evaluate(() => Date.now());
  const rows = makeRows(now - 30 * 60000);
  const pageReqs = [];
  await page.route(/\/api\/packets\?.*since=/, async (route) => {
    pageReqs.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(serve(rows, route.request().url())) });
  });
  await watchFeed(page, '__fed'); // every feed card the replay adds, by hash
  await page.evaluate(() => { while (window._liveVCR().speed !== 2) window._liveVcrSpeedCycle(); });
  // Start from a scrub to the window's start (as the #1502 suite does).
  await page.evaluate((since) => {
    const V = window._liveVCR();
    window._liveVcrPause(); V.scrubTs = since; document.getElementById('vcrPauseBtn').click();
  }, now - 31 * 60000);
  await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
  const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
  return { ctx, page, errors, rows, pageReqs, press };
}

// Past the first page, so the buffer holds both pages when the control is pressed.
async function playPastFirstPage(page) {
  await page.waitForFunction((n) => window.__fed.length > n, FIRST_PAGE + 10, { timeout: 30000 });
}

function checkFeed(fed, rows, pageReqs) {
  assert(pageReqs.length >= 2, 'the replay spans more than one page: ' + pageReqs.length);
  const dup = fed.filter((h, i) => fed.indexOf(h) !== i);
  assert(dup.length === 0, `no packet twice in the feed: ${dup.length} repeated, first ${dup[0]} at ${fed.indexOf(dup[0])}/${fed.lastIndexOf(dup[0])}`);
  assert(fed.length === N, `every packet reached the feed: ${fed.length}/${N}`);
  const want = rows.map((r) => r.hash);
  assert(fed.join() === want.join(), 'in order: first difference at ' + fed.findIndex((h, i) => h !== want[i]));
}

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    const size = `${vp.width}x${vp.height}`;

    await test(`${size}: a speed change goes on from the packet being played, at the new speed`, async () => {
      const { ctx, page, errors, rows, pageReqs, press } = await openReplay(vp);
      await playPastFirstPage(page);
      await press('#vcrSpeedBtn');
      const after = await page.evaluate(() => ({ speed: window._liveVCR().speed, label: document.getElementById('vcrSpeedBtn').textContent,
        lcd: document.getElementById('vcrLcdMode').textContent, mode: window._liveVCR().mode }));
      await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 60000 });
      const fed = await page.evaluate(() => window.__fed.slice());
      await ctx.close();
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(after.mode === 'REPLAY' && after.speed === 4 && after.label === '4x' && after.lcd === 'PLAY 4x', 'the replay runs on at 4x: ' + JSON.stringify(after));
      checkFeed(fed, rows, pageReqs);
    });

    await test(`${size}: Pause keeps the place; Play goes on from it in REPLAY`, async () => {
      const { ctx, page, errors, rows, pageReqs, press } = await openReplay(vp);
      await playPastFirstPage(page);
      await press('#vcrPauseBtn');
      const paused = await page.evaluate(() => ({ mode: window._liveVCR().mode, aria: document.getElementById('vcrPauseBtn').getAttribute('aria-label'), fed: window.__fed.length }));
      await page.waitForTimeout(800);
      const stillFed = await page.evaluate(() => window.__fed.length);
      await press('#vcrPauseBtn');
      const played = await page.evaluate(() => ({ mode: window._liveVCR().mode, aria: document.getElementById('vcrPauseBtn').getAttribute('aria-label') }));
      await page.waitForFunction(() => window._liveVCR().mode !== 'REPLAY', null, { timeout: 60000 });
      const fed = await page.evaluate(() => window.__fed.slice());
      await ctx.close();
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(paused.mode === 'PAUSED' && paused.aria === 'Play', 'Pause pauses: ' + JSON.stringify(paused));
      assert(stillFed === paused.fed, `nothing plays while paused: ${paused.fed} → ${stillFed}`);
      assert(played.mode === 'REPLAY' && played.aria === 'Pause', 'Play goes on with the replay, not LIVE: ' + JSON.stringify(played));
      checkFeed(fed, rows, pageReqs);
    });

    await test(`${size}: LIVE stays its own button: Pause, then LIVE ends the replay`, async () => {
      const { ctx, page, errors, press } = await openReplay(vp);
      await playPastFirstPage(page);
      await press('#vcrPauseBtn');
      await press('#vcrLiveBtn');
      const live = await page.evaluate(() => ({ mode: window._liveVCR().mode, fed: window.__fed.length }));
      await page.waitForTimeout(800);
      const fedLater = await page.evaluate(() => window.__fed.length);
      await ctx.close();
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(live.mode === 'LIVE', 'LIVE goes live: ' + JSON.stringify(live));
      assert(fedLater === live.fed && live.fed < N, `the replay does not go on: ${live.fed} → ${fedLater}`);
    });

    await test(`${size}: after leaving Live and coming back, Pause/Play never takes up the old replay`, async () => {
      const { ctx, page, errors, press } = await openReplay(vp);
      await playPastFirstPage(page);
      await press('#vcrPauseBtn');
      assert(await page.evaluate(() => window._liveVCR().mode) === 'PAUSED', 'paused before leaving');
      await leaveAndComeBack(page, vp);
      await watchFeed(page, '__fedBack'); // every replay card from now on, in the new page's feed
      const modes = [];
      for (let i = 0; i < 4; i++) {
        await press('#vcrPauseBtn');
        modes.push(await page.evaluate(() => window._liveVCR().mode));
      }
      await page.waitForTimeout(1500);
      const back = await page.evaluate(() => ({ mode: window._liveVCR().mode, fed: window.__fedBack.length, lcd: document.getElementById('vcrLcdMode').textContent }));
      await ctx.close();
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(modes.join() === 'PAUSED,LIVE,PAUSED,LIVE', 'every Play goes LIVE: ' + JSON.stringify(modes));
      assert(back.mode === 'LIVE' && back.fed === 0, 'nothing of the old replay plays: ' + JSON.stringify(back));
    });

    await test(`${size}: #1577 a Rewind whose first page is held when leaving Live plays nothing in the next visit; Speed keeps the last choice`, async () => {
      const touch = vp.width < 500;
      const ctx = await browser.newContext({ viewport: vp, isMobile: touch, hasTouch: touch });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
      const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
      await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.live-page', { timeout: 15000 });
      await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 15000 });
      await page.waitForTimeout(800);
      const now = await page.evaluate(() => Date.now());
      const oldRows = makeRows(now - 20 * 60000, { n: 20, tag: '15771', idBase: 8100000 });
      const newRows = makeRows(now - 10 * 60000, { n: 20, tag: '15772', idBase: 8200000 });
      // The first two Rewind pages (old visit, new visit) are held; later ones are the new visit's.
      const held = [];
      await page.route(/\/api\/packets\?.*since=/, async (route) => {
        if (held.length < 2) { held.push(route); return; }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(serve(newRows, route.request().url())) });
      });
      const answer = (route, rows) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(serve(rows, route.request().url())) });

      await press('#vcrRewindBtn');
      for (let i = 0; i < 50 && held.length < 1; i++) await page.waitForTimeout(100);
      assert(held.length === 1, 'the first visit asked for its first page: ' + held.length);
      await press('#vcrSpeedBtn'); // 1x → 2x
      await press('#vcrSpeedBtn'); // 2x → 4x, the last choice
      await leaveAndComeBack(page, vp);
      const speedBack = await page.evaluate(() => ({ speed: window._liveVCR().speed, label: document.getElementById('vcrSpeedBtn').textContent }));
      await watchFeed(page, '__fed1577');

      await press('#vcrRewindBtn');
      for (let i = 0; i < 50 && held.length < 2; i++) await page.waitForTimeout(100);
      assert(held.length === 2, 'the new visit asked for its own first page: ' + held.length);
      await answer(held[0], oldRows); // the old visit's first page lands now
      await page.waitForTimeout(1000);
      const afterOld = await page.evaluate(() => ({ mode: window._liveVCR().mode, fed: window.__fed1577.slice(),
        buffer: window._liveVCR().buffer.map((e) => e.pkt && e.pkt.hash).filter((h) => h && h.startsWith('15771')).length }));
      await answer(held[1], newRows);
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
      await page.waitForFunction(() => window._liveVCR().mode !== 'REPLAY', null, { timeout: 60000 });
      const fed = await page.evaluate(() => window.__fed1577.slice());
      await ctx.close();
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(speedBack.speed === 4 && speedBack.label === '4x', 'after coming back, Speed shows the last choice: ' + JSON.stringify(speedBack));
      assert(afterOld.mode === 'LIVE' && afterOld.fed.length === 0 && afterOld.buffer === 0, 'the old first page plays nothing: ' + JSON.stringify(afterOld));
      const oldFed = fed.filter((h) => h.startsWith('15771'));
      assert(oldFed.length === 0, 'no packet of the old visit in the feed: ' + oldFed.length);
      assert(fed.join() === newRows.map((r) => r.hash).join(), `the new Rewind plays its own page once, in order: ${fed.length}/${newRows.length}`);
    });
  }
  await browser.close();
  console.log(`\n#1518 live replay controls: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
