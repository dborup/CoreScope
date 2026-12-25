/**
 * E2E (#1502): a Live jump back in time fetches pages that follow the replay.
 *
 * /api/packets?…since=… is answered by a stand-in for the server with the
 * #1502 semantics (ascending id order, afterId, limit, maxObservations
 * ending the page before the packet that would pass it, truncated) and a
 * Date header 10 minutes ahead of the browser (a server clock the browser
 * does not share). 300 packets of 30 observations: the first page is cut by
 * observations (33 packets), the rest come in two more pages. Packets share
 * timestamps in runs, one of them across the first page boundary.
 *
 * Covered, at 1280x800 and at 375x560 (touch):
 *   - scrub-and-play and the Rewind button both ask for a small first page
 *     (limit 50, maxObservations 1000) and never for limit=10000 or 2000;
 *   - each next page starts after the last id of the previous answer
 *     (afterId, no offset), and later pages end one second after the
 *     server's Date of the first answer, not the browser clock (F8);
 *   - page 2 is asked for while the replay has nearly all of page 1 still
 *     to play: fails if the prefetch in startReplay is removed (F4);
 *   - the feed shows every packet once, in the order one answer would have
 *     played (time, then id), across both page boundaries;
 *   - after the last page the replay returns to LIVE;
 *   - the Rewind button says it replays the scope from its start (F6);
 *   - a failed page is tried again and the replay goes on; while it waits
 *     for a page, and when it gives up, a role=status line says so (F2);
 *     the retry line stays up while a try runs (round 3 R6);
 *   - a page given up while loaded packets still play says so without
 *     saying the replay stopped; when the replay then ends and goes LIVE,
 *     the line says why, for 15 s (round 3 R1, at 1x on a fake clock);
 *   - at 375x560 the status line covers none of the bar's controls (R3);
 *   - a new replay started while the old one waits for a page gets its
 *     first page once (the old replay's wait does not pull it in again).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1502-live-replay-pages-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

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

const SERVER_AHEAD_MS = 10 * 60000;

function serve(rows, url) {
  const q = new URL(url).searchParams;
  const limit = Number(q.get('limit'));
  const after = Number(q.get('afterId') || 0);
  const maxObs = Number(q.get('maxObservations') || 0);
  const kept = rows.filter((r) => r.id > after);
  const page = q.get('order') === 'asc' ? kept.slice(0, limit) : kept.slice().reverse().slice(0, limit);
  const out = { packets: page, total: kept.length, limit, offset: 0 };
  if (maxObs) {
    let sum = 0;
    for (let i = 0; i < page.length; i++) {
      sum += page[i].observations.length;
      if (sum > maxObs && i > 0) { out.packets = page.slice(0, i); out.truncated = true; out.nextOffset = i; break; }
    }
  }
  return out;
}

// The server's answer: JSON and a Date header from the server's own clock.
function fulfill(route, rows, url, browserNow) {
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { Date: new Date(browserNow + SERVER_AHEAD_MS).toUTCString() },
    body: JSON.stringify(serve(rows, url)),
  });
}

async function openLive(vp, opts) {
  const touch = vp.width < 500;
  const ctx = await browser.newContext({ viewport: vp, isMobile: touch, hasTouch: touch });
  const page = await ctx.newPage();
  // A fake clock that flows at real speed until the test runs it forward.
  if (opts && opts.clock) await page.clock.install();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e)));
  await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.live-page', { timeout: 15000 });
  await page.waitForFunction(() => window._liveVCR && document.getElementById('vcrRewindBtn'), null, { timeout: 15000 });
  await page.waitForTimeout(800);
  const now = await page.evaluate(() => Date.now());
  return { ctx, page, errors, now };
}

// In the page: every feed card the replay adds, every replay page request
// with the number of cards fed when it was made (synchronously, at the
// fetch call), and every text the page status line shows.
async function instrument(page) {
  await page.evaluate(() => {
    window.__fed = [];
    window.__pageReqs = [];
    window.__status = [];
    const feed = document.querySelector('#liveFeed .panel-content') || document.getElementById('liveFeed');
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.getAttribute('data-hash') && window._liveVCR().mode === 'REPLAY') window.__fed.push(n.getAttribute('data-hash'));
      }
    }).observe(feed, { childList: true, subtree: true });
    const st = document.getElementById('vcrPageStatus');
    new MutationObserver(() => {
      if (!st.hidden && st.textContent) window.__status.push({ kind: st.dataset.kind, text: st.textContent, role: st.getAttribute('role') });
    }).observe(st, { childList: true, characterData: true, subtree: true, attributes: true });
    const of = window.fetch;
    window.fetch = function (u) {
      if (/\/api\/packets\?.*since=/.test(String(u))) window.__pageReqs.push({ url: String(u), fed: window.__fed.length });
      return of.apply(this, arguments);
    };
    while (window._liveVCR().speed !== 8) window._liveVcrSpeedCycle();
  });
}

async function scrubTo(page, since) {
  await page.evaluate((since) => {
    const V = window._liveVCR();
    window._liveVcrPause(); V.scrubTs = since; document.getElementById('vcrPauseBtn').click();
  }, since);
}

// In the page: the bar's visible controls that the status line overlaps
// (round 3 R3). Each needs its own room below the line.
function coveredControls() {
  const st = document.getElementById('vcrPageStatus');
  const s = st.getBoundingClientRect();
  const out = [];
  for (const el of document.querySelectorAll('#vcrBar button, #vcrBar canvas, #vcrBar input, #vcrBar select, #vcrBar .vcr-lcd')) {
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || getComputedStyle(el).visibility === 'hidden') continue;
    const w = Math.min(b.right, s.right) - Math.max(b.left, s.left);
    const h = Math.min(b.bottom, s.bottom) - Math.max(b.top, s.top);
    if (w > 0.5 && h > 0.5) out.push((el.id || el.className) + ' ' + Math.round(w) + 'x' + Math.round(h));
  }
  return out;
}

let browser;

async function run(vp, way) {
  const { ctx, page, errors, now } = await openLive(vp);
  const rows = makeRows(now - 30 * 60000);
  const requests = [];
  await page.route(/\/api\/packets\?.*since=/, async (route) => {
    const url = route.request().url();
    const vcr = await page.evaluate(() => ({ mode: window._liveVCR().mode })).catch(() => null);
    requests.push({ url, vcr });
    await fulfill(route, rows, url, now);
  });
  await instrument(page);
  const label = await page.evaluate(() => {
    const b = document.getElementById('vcrRewindBtn');
    return { title: b.title, aria: b.getAttribute('aria-label') };
  });

  if (way === 'scrub') {
    await scrubTo(page, now - 31 * 60000);
  } else {
    await page.evaluate(() => { window._liveVCR().timelineScope = 3600000; document.getElementById('vcrRewindBtn').click(); });
  }

  await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
  await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 60000 });
  await page.waitForTimeout(200);
  const got = await page.evaluate(() => ({ fed: window.__fed.slice(), pageReqs: window.__pageReqs.slice() }));
  await ctx.close();
  return { requests, fed: got.fed, pageReqs: got.pageReqs, rows, errors, now, label };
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
          assert(q.get('offset') === null, 'no offset cursor (eviction moves it): ' + q);
        }
        assert(qs[0].get('limit') === '50' && qs[0].get('maxObservations') === '1000' && qs[0].get('afterId') === null, 'small first page: ' + qs[0]);
        assert(qs[0].get('until') === null, 'the first page is not bounded by the browser clock: ' + qs[0]);
        // Later pages end 1 s after the server's Date (seconds) of the first answer.
        const serverUntil = new Date(Math.floor((r.now + SERVER_AHEAD_MS) / 1000) * 1000 + 1000).toISOString();
        for (const q of qs.slice(1)) assert(q.get('until') === serverUntil, `until is the server's clock ${serverUntil}: ` + q);
        // The first answer is cut after 33 packets (33 × 30 > 1000).
        assert(qs[1].get('afterId') === String(7000000 + 32), 'the second page starts after the last id of the first: ' + qs[1]);
        assert(qs[1].get('maxObservations') === '5000', 'later pages are bounded by observations: ' + qs[1]);
        assert(qs[2].get('afterId') === String(7000000 + 33 + 166 - 1), 'the third page follows the second (cut at 166): ' + qs[2]);
        for (let i = 1; i < r.requests.length; i++) {
          const v = r.requests[i].vcr;
          assert(v && v.mode === 'REPLAY', `page ${i + 1} was asked for during the replay: ` + JSON.stringify(v));
        }
        // F4: page 1 holds 33 groups. With the prefetch, page 2 is asked for
        // on the first tick; without it, only after all 33 have played.
        assert(r.pageReqs.length >= 2 && r.pageReqs[1].fed < 10, 'page 2 asked for well before page 1 ran out: ' + JSON.stringify(r.pageReqs.map((x) => x.fed)));
        assert(r.label.title === 'Replay the last 1 h from its start' && r.label.aria === r.label.title, 'Rewind says what it replays: ' + JSON.stringify(r.label));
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
      await fulfill(route, k <= 2 ? rowsA : rowsB, url, now);
    });
    await page.evaluate(() => { while (window._liveVCR().speed !== 8) window._liveVcrSpeedCycle(); });
    await page.evaluate((since) => {
      const V = window._liveVCR();
      window._liveVcrPause(); V.scrubTs = since; document.getElementById('vcrPauseBtn').click();
    }, now - 31 * 60000);
    await page.waitForFunction(() => window._liveVCR().playhead > 0, null, { timeout: 10000 });
    await page.waitForTimeout(1000); // A has played its 33 groups and waits for page 2
    // F2: while the replay waits for a slow page, a role=status line says so.
    const waiting = await page.evaluate(() => {
      const st = document.getElementById('vcrPageStatus');
      return { hidden: st.hidden, kind: st.dataset.kind, role: st.getAttribute('role'), text: st.textContent };
    });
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
    assert(!waiting.hidden && waiting.kind === 'waiting' && waiting.role === 'status' && /Loading more packets/.test(waiting.text), 'it says when it waits for a page: ' + JSON.stringify(waiting));
    assert(r.a === 0, 'no entry of the old replay in the new buffer: ' + JSON.stringify(r));
    assert(r.n === r.unique, 'every observation once: ' + JSON.stringify(r));
  });

  // F2: a failed page is tried again after growing waits, keeps its place,
  // and the user sees a role=status line while it waits and retries.
  await test('1280x800: a page that fails twice is tried again; the replay goes on with every packet once', async () => {
    const { ctx, page, errors, now } = await openLive({ width: 1280, height: 800 });
    const rows = makeRows(now - 30 * 60000);
    let n = 0;
    const urls = [];
    await page.route(/\/api\/packets\?.*since=/, async (route) => {
      const url = route.request().url();
      const k = ++n;
      urls.push(url);
      if (k === 2 || k === 3) return route.fulfill({ status: 500, body: 'boom' });
      if (k === 4) await new Promise((r) => setTimeout(r, 1500)); // the replay now waits for it
      await fulfill(route, rows, url, now);
    });
    await instrument(page);
    await page.evaluate(() => { window.LiveReplayPages.RETRY_DELAYS = [150, 300, 600]; });
    await scrubTo(page, now - 31 * 60000);
    await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
    await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 60000 });
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const st = document.getElementById('vcrPageStatus');
      return { fed: window.__fed.slice(), status: window.__status.slice(), hidden: st.hidden };
    });
    await ctx.close();
    assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
    const after = urls.map((u) => new URL(u).searchParams.get('afterId'));
    assert(after[1] === after[2] && after[2] === after[3], 'every try asks for the same page (the place is kept): ' + after.join());
    assert(r.fed.length === N && new Set(r.fed).size === N, `every packet once after the retries: ${r.fed.length}/${N}`);
    const retries = r.status.filter((x) => x.kind === 'retry');
    assert(retries.length >= 2 && retries.every((x) => x.role === 'status'), 'a role=status line per try: ' + JSON.stringify(r.status));
    assert(/Trying again in/.test(retries[0].text) && /1 of 3/.test(retries[0].text) && /2 of 3/.test(retries[retries.length - 1].text), 'it says when it tries again: ' + JSON.stringify(retries));
    // R6: a try that runs keeps the retry line up (the "Loading more
    // packets…" line belongs to a page that is slow, not failed).
    assert(r.hidden, 'the line goes away once the replay has its pages');
  });

  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    await test(`${vp.width}x${vp.height}: a page that fails every try ends the replay with a visible message`, async () => {
      const { ctx, page, errors, now } = await openLive(vp);
      const rows = makeRows(now - 30 * 60000);
      let n = 0;
      await page.route(/\/api\/packets\?.*since=/, async (route) => {
        const url = route.request().url();
        if (++n >= 2) return route.fulfill({ status: 503, body: 'down' });
        await fulfill(route, rows, url, now);
      });
      await instrument(page);
      // The last wait is long, so page 1's 33 groups (at 8x) have played
      // and the replay waits when the page is given up.
      await page.evaluate(() => { window.LiveReplayPages.RETRY_DELAYS = [100, 200, 2500]; });
      await scrubTo(page, now - 31 * 60000);
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
      await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 30000 });
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const st = document.getElementById('vcrPageStatus');
        const b = st.getBoundingClientRect();
        return {
          fed: window.__fed.length, n: window.__pageReqs.length,
          hidden: st.hidden, kind: st.dataset.kind, role: st.getAttribute('role'), text: st.textContent,
          box: { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height },
          vw: window.innerWidth, vh: window.innerHeight,
          scrollX: document.documentElement.scrollWidth > window.innerWidth,
          creditBottom: (() => { const c = document.querySelector('#liveMap .leaflet-control-attribution'); return c ? c.getBoundingClientRect().bottom : null; })(),
          gaveUp: window.__status.filter((x) => x.kind === 'gaveup').length,
        };
      });
      const covered = await page.evaluate(coveredControls);
      await ctx.close();
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(r.n === 1 + 4, 'the first page and four tries of the second: ' + r.n);
      assert(r.gaveUp === 0, 'the replay was already waiting, so the stop is final at once (no "playing what is loaded")');
      assert(covered.length === 0, 'the status line covers no control of the bar (R3): ' + covered.join(', '));
      assert(r.fed === 33, 'page 1 played to its end: ' + r.fed);
      assert(!r.hidden && r.kind === 'failed' && r.role === 'status', 'a role=status failure line: ' + JSON.stringify(r));
      assert(/Replay stopped/.test(r.text) && /HTTP 503/.test(r.text), 'it says why: ' + r.text);
      assert(r.box.w > 0 && r.box.h > 0 && r.box.top >= 0 && r.box.bottom <= r.vh && r.box.left >= 0 && r.box.right <= r.vw, 'visible in the viewport: ' + JSON.stringify(r));
      assert(!r.scrollX, 'no sideways scroll');
      assert(r.creditBottom == null || r.creditBottom <= r.box.top + 1, 'the map credit stays above the line, uncovered: ' + JSON.stringify(r));
    });
  }

  // Round 3 R1: at 1x the prefetch asks for page 2 with nearly all of page 1
  // still to play, so a page that fails every try is given up (after
  // 1+2+4+8 s) while packets still play. The line must not say the replay
  // stopped then; when it really ends and goes LIVE, it says why, for 15 s.
  // 60 packets 1.2 s apart, page 1 holds 50; a fake clock runs it forward.
  // Also R6: from the first retry to the give-up the line never hides.
  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    await test(`${vp.width}x${vp.height}: a page given up while packets still play says so; going LIVE says why`, async () => {
      const { ctx, page, errors, now } = await openLive(vp, { clock: true });
      const rows = makeRows(now - 30 * 60000).slice(0, 60).map((r, i) => {
        const ts = new Date(now - 30 * 60000 + i * 1200).toISOString();
        return Object.assign({}, r, { timestamp: ts, first_seen: ts, observation_count: 1,
          observations: [Object.assign({}, r.observations[0], { timestamp: ts })] });
      });
      let n = 0;
      await page.route(/\/api\/packets\?.*since=/, async (route) => {
        const url = route.request().url();
        if (++n >= 2) return route.fulfill({ status: 503, body: 'down' });
        await fulfill(route, rows, url, now);
      });
      await instrument(page);
      await page.evaluate((coveredSrc) => {
        while (window._liveVCR().speed !== 1) window._liveVcrSpeedCycle();
        window.__trace = [];
        const st = document.getElementById('vcrPageStatus');
        const rec = () => window.__trace.push({ t: Date.now(), mode: window._liveVCR().mode, hidden: st.hidden, kind: st.dataset.kind || null,
          text: st.textContent, fed: window.__fed.length, covered: st.hidden ? [] : window.__covered() });
        window.__covered = new Function('return (' + coveredSrc + ')')();
        new MutationObserver(rec).observe(st, { childList: true, characterData: true, subtree: true, attributes: true });
        let last = window._liveVCR().mode;
        setInterval(() => { const m = window._liveVCR().mode; if (m !== last) { last = m; rec(); } }, 50);
      }, coveredControls.toString());
      const t0 = await page.evaluate(() => Date.now());
      await scrubTo(page, now - 31 * 60000);
      await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
      let liveAt = null;
      for (let i = 0; i < 400; i++) {
        await page.clock.runFor(500);
        await page.waitForTimeout(15);
        const st = await page.evaluate(() => ({ mode: window._liveVCR().mode, t: Date.now() }));
        if (st.mode === 'LIVE' && liveAt == null) liveAt = st.t;
        if (liveAt != null && st.t - liveAt > 16500) break;
      }
      const r = await page.evaluate(() => ({ trace: window.__trace.slice(), fed: window.__fed.length, reqs: window.__pageReqs.length,
        hidden: document.getElementById('vcrPageStatus').hidden }));
      await ctx.close();
      const tr = r.trace;
      const show = (x) => `${x.t - t0}ms ${x.mode} ${x.hidden ? '(hidden)' : x.kind + ': ' + x.text} fed=${x.fed}`;
      const dump = tr.map(show).join('\n    ');
      assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
      assert(liveAt != null, 'the replay went LIVE:\n    ' + dump);
      assert(r.reqs === 1 + 1 + 4, 'the first page, then page 2 and its four tries: ' + r.reqs);
      assert(r.fed === 50, 'page 1 played to its end: ' + r.fed);
      const gave = tr.findIndex((x) => !x.hidden && x.kind === 'gaveup');
      assert(gave >= 0, 'a line when the page is given up:\n    ' + dump);
      const g = tr[gave];
      assert(g.mode === 'REPLAY' && g.fed < 50, 'given up while packets still play: ' + show(g));
      assert(/Could not load more packets/.test(g.text) && /HTTP 503/.test(g.text) && !/stop/i.test(g.text), 'it does not claim the replay stopped: ' + g.text);
      assert(!tr.some((x) => x.mode === 'REPLAY' && x.kind === 'failed'), 'no "Replay stopped" while it plays:\n    ' + dump);
      // R6: the retry line stays up while each try runs.
      const firstRetry = tr.findIndex((x) => !x.hidden && x.kind === 'retry');
      assert(firstRetry >= 0 && firstRetry < gave, 'retry lines before the give-up:\n    ' + dump);
      assert(!tr.slice(firstRetry, gave).some((x) => x.hidden), 'the line never hides between tries (R6):\n    ' + dump);
      // The line stays up from the give-up to the end of the replay.
      assert(!tr.slice(gave).some((x) => x.mode === 'REPLAY' && x.hidden), 'the give-up line stays up while the replay plays:\n    ' + dump);
      const atLive = tr.find((x) => x.mode === 'LIVE');
      const lastLive = tr.filter((x) => x.mode === 'LIVE');
      const stopped = lastLive.find((x) => !x.hidden && x.kind === 'failed');
      assert(stopped && /Replay stopped/.test(stopped.text) && /HTTP 503/.test(stopped.text), 'going LIVE says why:\n    ' + dump);
      assert(atLive && !atLive.hidden && atLive.kind === 'failed', 'the reason is up when the mode turns LIVE: ' + show(atLive));
      const hideAt = lastLive.find((x) => x.hidden && x.t > stopped.t);
      assert(hideAt && hideAt.t - stopped.t >= 14500 && hideAt.t - stopped.t <= 16000, 'the reason stays up for 15 s: ' + (hideAt ? hideAt.t - stopped.t : 'never hidden'));
      assert(r.hidden, 'then the line goes away');
      if (vp.width < 500) {
        const cov = tr.filter((x) => x.covered && x.covered.length);
        assert(cov.length === 0, 'the status line covers no control of the bar (R3): ' + cov.map((x) => show(x) + ' → ' + x.covered.join(', ')).join('\n    '));
      }
    });
  }

  // F3: pages follow id order, so a page can bring a packet older than the
  // time already played (a late upload). It plays once, and neither the
  // replay's LCD clock nor its timeline playhead jumps back for it.
  await test('1280x800: a late packet in a later page plays once; the clock never runs back', async () => {
    const { ctx, page, errors, now } = await openLive({ width: 1280, height: 800 });
    const rows = makeRows(now - 30 * 60000);
    const late = rows[250]; // in page 3, which arrives after the replay passed its time
    const early = rows[2].timestamp;
    late.timestamp = late.first_seen = early;
    late.observations.forEach((o) => { o.timestamp = early; });
    let k = 0;
    await page.route(/\/api\/packets\?.*since=/, async (route) => {
      if (++k === 3) await new Promise((r) => setTimeout(r, 2500));
      await fulfill(route, rows, route.request().url(), now);
    });
    await instrument(page);
    await page.evaluate(() => {
      window.__heads = [];
      window.__clock = [];
      const el = document.getElementById('vcrPlayhead');
      new MutationObserver(() => {
        if (window._liveVCR().mode === 'REPLAY') window.__heads.push(parseFloat(el.style.left));
      }).observe(el, { attributes: true, attributeFilter: ['style'] });
      // The LCD clock says its time in its aria-label ("VCR time: HH:MM:SS").
      const lcd = document.getElementById('vcrLcdCanvas');
      new MutationObserver(() => {
        const m = /(\d\d):(\d\d):(\d\d)/.exec(lcd.getAttribute('aria-label') || '');
        if (m && window._liveVCR().mode === 'REPLAY') window.__clock.push(+m[1] * 3600 + +m[2] * 60 + +m[3]);
      }).observe(lcd, { attributes: true, attributeFilter: ['aria-label'] });
    });
    await scrubTo(page, now - 31 * 60000);
    await page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
    await page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 60000 });
    const r = await page.evaluate(() => ({ fed: window.__fed.slice(), heads: window.__heads.slice(), clock: window.__clock.slice(), status: window.__status.slice(),
      hidden: document.getElementById('vcrPageStatus').hidden }));
    await ctx.close();
    assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
    assert(r.fed.length === N && new Set(r.fed).size === N, `every packet once: ${r.fed.length}/${N}`);
    assert(r.fed.indexOf(late.hash) > 30, 'the late packet plays when its page arrives: ' + r.fed.indexOf(late.hash));
    let worst = 0;
    for (let i = 1; i < r.heads.length; i++) worst = Math.min(worst, r.heads[i] - r.heads[i - 1]);
    assert(r.heads.length > 50, 'the playhead moved during the replay: ' + r.heads.length);
    assert(worst > -3, 'the playhead never ran back (largest step back ' + worst.toFixed(1) + ' px)');
    let back = 0;
    for (let i = 1; i < r.clock.length; i++) {
      const d = r.clock[i] - r.clock[i - 1];
      if (d > -43200) back = Math.min(back, d); // a step over local midnight is not a step back
    }
    assert(r.clock.length > 50, 'the clock ticked during the replay: ' + r.clock.length);
    assert(back === 0, 'the replay clock never ran back (largest step back ' + back + ' s)');
    assert(r.hidden, 'no status line is left up');
  });

  // F6: the Rewind button names the scope it replays from its start.
  await test('375x560: the Rewind label follows the scope', async () => {
    const { ctx, page, errors } = await openLive({ width: 375, height: 560 });
    // On a touch phone 6h is in the scope menu (#1565).
    await page.tap('[data-vcr-scope-more]');
    await page.tap('.vcr-scope-more-item[data-scope="21600000"]');
    const r = await page.evaluate(() => {
      const b = document.getElementById('vcrRewindBtn');
      return { title: b.title, aria: b.getAttribute('aria-label') };
    });
    await ctx.close();
    assert(errors.length === 0, 'page errors: ' + errors.join('\n'));
    assert(r.title === 'Replay the last 6 h from its start' && r.aria === r.title, JSON.stringify(r));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
