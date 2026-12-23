/**
 * E2E (#1502): a Live jump back in time fetches pages that follow the replay.
 *
 * /api/packets?…since=… is answered by a stand-in for the server with the
 * #1502 semantics (ascending id order, offset, limit, maxObservations ending
 * the page before the packet that would pass it, truncated + nextOffset).
 * 300 packets of 30 observations: the first page is cut by observations
 * (33 packets), the rest come in two more pages. Packets share timestamps in
 * runs, one of them across the first page boundary.
 *
 * Covered, at 1280x800 and at 375x560 (touch):
 *   - scrub-and-play and the Rewind button both ask for a small first page
 *     (limit 50, maxObservations 1000) and never for limit=10000 or 2000;
 *     every page has the same until (the replay's start), so it ends;
 *   - each next page starts at the previous answer's nextOffset (or
 *     offset + packets) and is asked for while the replay still has
 *     packets to play (REPLAY, not at the end of the buffer);
 *   - the feed shows every packet once, in the order one answer would have
 *     played (time, then id), across both page boundaries;
 *   - after the last page the replay returns to LIVE;
 *   - a new replay started while the old one waits for a page gets its
 *     first page once (the old replay's wait does not pull it in again).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1502-live-replay-pages-e2e.js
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

const N = 300, OBS = 30;
function makeRows(t0) {
  const rows = [];
  let t = t0;
  for (let i = 0; i < N; i++) {
    // Runs of three equal timestamps; packets 31-35 share one, across the
    // first page's cut after packet 33.
    if (i % 3 === 0 && !(i > 30 && i <= 35)) t += 40;
    const hash = ('15020' + String(i).padStart(5, '0')).padEnd(16, 'a');
    const ts = new Date(t).toISOString();
    const observations = [];
    for (let j = 0; j < OBS; j++) {
      observations.push({ id: i * 100 + j, observer_id: 'obs-1502-' + j, observer_name: 'E2E-1502-' + j, timestamp: ts, snr: 5, rssi: -90, path_json: '[]' });
    }
    rows.push({ id: 7000000 + i, hash, raw_hex: '15000102030405060708090a0b0c0d0e0f', timestamp: ts, first_seen: ts, path_json: '[]',
      payload_type: 5, decoded_json: JSON.stringify({ type: 'GRP_TXT', channel: '#e2e', text: 'replay ' + i }), observation_count: OBS, observations });
  }
  return rows;
}

function serve(rows, url) {
  const q = new URL(url).searchParams;
  const limit = Number(q.get('limit')), offset = Number(q.get('offset') || 0);
  const maxObs = Number(q.get('maxObservations') || 0);
  let page = q.get('order') === 'asc' ? rows.slice(offset, offset + limit) : rows.slice().reverse().slice(offset, offset + limit);
  const out = { packets: page, total: rows.length, limit, offset };
  if (maxObs) {
    let sum = 0;
    for (let i = 0; i < page.length; i++) {
      sum += page[i].observations.length;
      if (sum > maxObs && i > 0) { out.packets = page.slice(0, i); out.truncated = true; out.nextOffset = offset + i; break; }
    }
  }
  return out;
}

let browser;

async function run(vp, way) {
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
  const requests = [];
  await page.route(/\/api\/packets\?.*since=/, async (route) => {
    const url = route.request().url();
    const vcr = await page.evaluate(() => ({ mode: window._liveVCR().mode, playhead: window._liveVCR().playhead, buffer: window._liveVCR().buffer.length })).catch(() => null);
    requests.push({ url, vcr });
    await route.fulfill({ json: serve(rows, url) });
  });
  // Every feed card the replay adds, in order.
  await page.evaluate(() => {
    window.__fed = [];
    const feed = document.querySelector('#liveFeed .panel-content') || document.getElementById('liveFeed');
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.getAttribute('data-hash') && window._liveVCR().mode === 'REPLAY') window.__fed.push(n.getAttribute('data-hash'));
      }
    }).observe(feed, { childList: true, subtree: true });
    while (window._liveVCR().speed !== 8) window._liveVcrSpeedCycle();
  });

  await page.evaluate(({ way, since }) => {
    const V = window._liveVCR();
    if (way === 'scrub') {
      window._liveVcrPause();
      V.scrubTs = since;
      document.getElementById('vcrPauseBtn').click();
    } else {
      V.timelineScope = 3600000;
      document.getElementById('vcrRewindBtn').click();
    }
  }, { way, since: now - 31 * 60000 });

  await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
  await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 60000 });
  await page.waitForTimeout(200);
  const fed = await page.evaluate(() => window.__fed.slice());
  await ctx.close();
  return { requests, fed, rows, errors };
}

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    for (const way of ['scrub', 'rewind']) {
      await test(`${vp.width}x${vp.height} ${way}: pages follow the replay, same packets in the same order`, async () => {
        const r = await run(vp, way);
        assert(r.errors.length === 0, 'page errors: ' + r.errors.join('\n'));
        const qs = r.requests.map((x) => new URL(x.url).searchParams);
        assert(qs.length === 3 || qs.length === 4, 'three pages (and one empty answer at most): ' + r.requests.map((x) => x.url).join('\n'));
        for (const q of qs) {
          assert(q.get('order') === 'asc' && q.get('expand') === 'observations', 'ascending, expanded: ' + q);
          assert(q.get('limit') !== '10000' && q.get('limit') !== '2000', 'no single big answer: ' + q);
          assert(q.get('until') === qs[0].get('until') && Date.parse(q.get('until')) > Date.parse(q.get('since')), 'every page ends at the replay start: ' + q);
        }
        assert(qs[0].get('limit') === '50' && qs[0].get('maxObservations') === '1000' && qs[0].get('offset') === '0', 'small first page: ' + qs[0]);
        // The first answer is cut after 33 packets (33 × 30 > 1000).
        assert(qs[1].get('offset') === '33', 'the second page starts at nextOffset 33: ' + qs[1]);
        assert(qs[1].get('maxObservations') === '5000', 'later pages are bounded by observations: ' + qs[1]);
        assert(qs[2].get('offset') === String(33 + 166), 'the third page follows the second (cut at 166): ' + qs[2]);
        for (let i = 1; i < r.requests.length; i++) {
          const v = r.requests[i].vcr;
          assert(v && v.mode === 'REPLAY', `page ${i + 1} was asked for during the replay: ` + JSON.stringify(v));
        }
        const want = r.rows.slice().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.id - b.id).map((x) => x.hash);
        const seen = new Set(r.fed);
        assert(seen.size === r.fed.length, 'no packet twice in the feed');
        assert(r.fed.length === N, `every packet reached the feed: ${r.fed.length}/${N}`);
        assert(r.fed.join() === want.join(), 'one answer\'s order: first difference at ' + r.fed.findIndex((h, i) => h !== want[i]));
      });
    }
  }
  // Review finding: a replay waiting for its next page when a new replay
  // starts must not hand the new replay's first page in a second time.
  await test('1280x800: a new replay while the old one waits for a page gets its first page once', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.live-page', { timeout: 15000 });
    await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 15000 });
    await page.waitForTimeout(800);
    const now = await page.evaluate(() => Date.now());
    const rowsA = makeRows(now - 30 * 60000);
    const rowsB = makeRows(now - 20 * 60000).map((r) => Object.assign({}, r, { hash: r.hash.replace(/^15020/, '1502b'), id: r.id + 1000 }));
    let n = 0;
    await page.route(/\/api\/packets\?.*since=/, async (route) => {
      const url = route.request().url();
      const k = ++n;
      // 1: A's first page at once. 2: A's second page after 2 s, so A has
      // played its first page and waits. 3: B's first page after 3.5 s, so
      // it is still in flight when A's second page settles.
      if (k === 2) await new Promise((r) => setTimeout(r, 2000));
      if (k === 3) await new Promise((r) => setTimeout(r, 3500));
      await route.fulfill({ json: serve(k <= 2 ? rowsA : rowsB, url) });
    });
    await page.evaluate(() => { while (window._liveVCR().speed !== 8) window._liveVcrSpeedCycle(); });
    await page.evaluate((since) => {
      const V = window._liveVCR();
      window._liveVcrPause(); V.scrubTs = since; document.getElementById('vcrPauseBtn').click();
    }, now - 31 * 60000);
    await page.waitForFunction(() => window._liveVCR().playhead > 0, null, { timeout: 10000 });
    await page.waitForTimeout(1000); // A has played its 33 groups and waits for page 2
    await page.evaluate((since) => {
      const V = window._liveVCR();
      window._liveVcrPause(); V.scrubTs = since; document.getElementById('vcrPauseBtn').click();
    }, now - 21 * 60000);
    await page.waitForFunction(() => window._liveVCR().buffer.length > 0 && window._liveVCR().buffer[0].pkt.hash.startsWith('1502b'), null, { timeout: 10000 });
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => {
      const keys = window._liveVCR().buffer.map((e) => e.pkt.hash + '/' + e.pkt.observer_id);
      return { n: keys.length, unique: new Set(keys).size, a: keys.filter((k) => k.startsWith('15020')).length };
    });
    await ctx.close();
    assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
    assert(r.a === 0, 'no entry of the old replay in the new buffer: ' + JSON.stringify(r));
    assert(r.n === r.unique, 'every observation once: ' + JSON.stringify(r));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
