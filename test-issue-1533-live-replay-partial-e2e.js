#!/usr/bin/env node
/* #1533 — Live replay: a slow first page says it loads, and a page the
 * server marks partial (packets gone from its memory that it could not read
 * from its database) says packets were skipped, in the replay's role=status
 * line, instead of jumping on without a word.
 *
 * /api/packets?since= is stubbed (ascending id order, afterId, limit, a
 * Date header) so the timing and the partial flag are deterministic; the
 * server side is covered by cmd/server/replay_evicted_1533_test.go.
 *
 * At 1280x800 (click) and 375x560 (touch, tap), Rewind pressed for real:
 *   1. first page held 1.5 s: "Loading packets…" (role=status) on screen,
 *      covering no bar control and not the map credit; gone once the page
 *      has come, and every packet plays;
 *   2. pages at once, none partial: the line never shows;
 *   3. the second page partial: the "skipped" line shows once and stays up
 *      while the rest plays, on screen and covering nothing; every packet
 *      the server answered plays once.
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

// 120 packets 40 ms apart, one observation each: a first page of 50 and a
// second of 70 (the client asks for 50, then 500).
const N = 120;
function makeRows(t0) {
  const rows = [];
  for (let i = 0; i < N; i++) {
    const ts = new Date(t0 + i * 40).toISOString();
    rows.push({ id: 8000000 + i, hash: ('15330' + String(i).padStart(5, '0')).padEnd(16, 'b'), raw_hex: '15000102030405060708090a0b0c0d0e0f',
      timestamp: ts, first_seen: ts, path_json: '[]', payload_type: 5,
      decoded_json: JSON.stringify({ type: 'GRP_TXT', channel: '#e2e', text: 'replay ' + i }), observation_count: 1,
      observations: [{ id: i, observer_id: 'obs-1533', observer_name: 'E2E-1533', timestamp: ts, snr: 5, rssi: -90, path_json: '[]' }] });
  }
  return rows;
}

function serve(rows, url, extra) {
  const q = new URL(url).searchParams;
  const limit = Number(q.get('limit'));
  const after = Number(q.get('afterId') || 0);
  const kept = rows.filter((r) => r.id > after);
  return Object.assign({ packets: kept.slice(0, limit), total: kept.length, limit, offset: 0 }, extra);
}

// In the page: the bar's visible controls the status line overlaps (as in
// the #1502 suite, round 3 R3).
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

// In the page: the status line now, where it is, and what it covers.
function lineNow() {
  const st = document.getElementById('vcrPageStatus');
  const b = st.getBoundingClientRect();
  const c = document.querySelector('#liveMap .leaflet-control-attribution');
  return {
    hidden: st.hidden, kind: st.dataset.kind || null, role: st.getAttribute('role'), text: st.textContent,
    box: { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height },
    vw: window.innerWidth, vh: window.innerHeight, mode: window._liveVCR().mode,
    scrollX: document.documentElement.scrollWidth > window.innerWidth,
    creditBottom: c ? c.getBoundingClientRect().bottom : null,
    covered: window.__covered(),
  };
}

function assertOnScreen(r, what) {
  assert(!r.hidden && r.role === 'status', what + ': a role=status line: ' + JSON.stringify(r));
  assert(r.box.w > 0 && r.box.h > 0 && r.box.top >= 0 && r.box.bottom <= r.vh && r.box.left >= 0 && r.box.right <= r.vw, what + ': in the viewport: ' + JSON.stringify(r.box));
  assert(!r.scrollX, what + ': no sideways scroll');
  assert(r.covered.length === 0, what + ': covers no bar control: ' + r.covered.join(', '));
  assert(r.creditBottom == null || r.creditBottom <= r.box.top + 1, what + ': the map credit stays above the line: ' + JSON.stringify(r));
}

let browser;

// Opens Live, stubs the replay's pages (answer(k, url) -> { delayMs, extra })
// and records the feed and every status line text.
async function openLive(vp, answer) {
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
  let k = 0;
  const urls = [];
  await page.route(/\/api\/packets\?.*since=/, async (route) => {
    const url = route.request().url();
    urls.push(url);
    const a = answer(++k) || {};
    if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { Date: new Date(now).toUTCString() },
      body: JSON.stringify(serve(rows, url, a.extra)) });
  });
  await page.evaluate((coveredSrc) => {
    window.__covered = new Function('return (' + coveredSrc + ')')();
    window.__fed = [];
    window.__status = [];
    const feed = document.querySelector('#liveFeed .panel-content') || document.getElementById('liveFeed');
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.getAttribute('data-hash') && window._liveVCR().mode === 'REPLAY') window.__fed.push(n.getAttribute('data-hash'));
      }
    }).observe(feed, { childList: true, subtree: true });
    const st = document.getElementById('vcrPageStatus');
    new MutationObserver(() => {
      if (!st.hidden && st.textContent) window.__status.push({ kind: st.dataset.kind, text: st.textContent });
    }).observe(st, { childList: true, characterData: true, subtree: true, attributes: true });
    while (window._liveVCR().speed !== 8) window._liveVcrSpeedCycle();
  }, coveredControls.toString());
  const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
  return { ctx, page, errors, rows, urls, press };
}

async function fedAndStatus(page) {
  return page.evaluate(() => ({ fed: window.__fed.slice(), status: window.__status.slice() }));
}

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    const size = vp.width + 'x' + vp.height;

    await test(`${size}: a slow first page says it loads; the line goes when the page comes`, async () => {
      const L = await openLive(vp, (k) => (k === 1 ? { delayMs: 1500 } : null));
      await L.press('#vcrRewindBtn');
      await L.page.waitForFunction(() => { const st = document.getElementById('vcrPageStatus'); return !st.hidden && st.dataset.kind === 'waiting'; }, null, { timeout: 1400 });
      const during = await L.page.evaluate(lineNow);
      await L.page.waitForFunction(() => window._liveVCR().mode === 'LIVE' && window.__fed.length > 0, null, { timeout: 30000 });
      const after = await L.page.evaluate(lineNow);
      const r = await fedAndStatus(L.page);
      await L.ctx.close();
      assert(L.errors.length === 0, 'page errors: ' + L.errors.join('\n'));
      assert(during.text === 'Loading packets…', 'it says the first page loads: ' + JSON.stringify(during));
      assertOnScreen(during, 'waiting line');
      assert(after.hidden, 'the line is gone once the replay has its page');
      assert(r.fed.length === N && new Set(r.fed).size === N, `every packet once: ${r.fed.length}/${N}`);
    });

    await test(`${size}: pages that come at once show no line`, async () => {
      const L = await openLive(vp, () => null);
      await L.press('#vcrRewindBtn');
      await L.page.waitForFunction(() => window._liveVCR().mode === 'REPLAY', null, { timeout: 10000 });
      await L.page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 30000 });
      const r = await fedAndStatus(L.page);
      await L.ctx.close();
      assert(L.errors.length === 0, 'page errors: ' + L.errors.join('\n'));
      assert(L.urls.length >= 2, 'precondition: the replay ran through two pages: ' + L.urls.length);
      assert(r.status.length === 0, 'no status line at all: ' + JSON.stringify(r.status));
      assert(r.fed.length === N, `every packet: ${r.fed.length}/${N}`);
    });

    await test(`${size}: a page marked partial says once that packets were skipped, and stays up while the replay plays`, async () => {
      // Page 2 comes after 600 ms, so page 1 is still playing when it says so.
      const L = await openLive(vp, (k) => (k === 2 ? { delayMs: 600, extra: { partial: true } } : null));
      await L.page.evaluate(() => { while (window._liveVCR().speed !== 1) window._liveVcrSpeedCycle(); });
      await L.press('#vcrRewindBtn');
      await L.page.waitForFunction(() => document.getElementById('vcrPageStatus').dataset.kind === 'partial', null, { timeout: 10000 });
      const shown = await L.page.evaluate(lineNow);
      await L.page.waitForTimeout(1000);
      const later = await L.page.evaluate(lineNow);
      await L.page.evaluate(() => { while (window._liveVCR().speed !== 8) window._liveVcrSpeedCycle(); });
      await L.page.waitForFunction(() => window._liveVCR().mode === 'LIVE', null, { timeout: 30000 });
      const r = await fedAndStatus(L.page);
      await L.ctx.close();
      assert(L.errors.length === 0, 'page errors: ' + L.errors.join('\n'));
      assert(L.urls.length >= 2 && new URL(L.urls[1]).searchParams.get('afterId') === String(8000049), 'precondition: page 2 after page 1: ' + L.urls.join('\n'));
      assert(shown.mode === 'REPLAY', 'said while the replay plays: ' + shown.mode);
      assert(/skipped/.test(shown.text), 'it says packets were skipped: ' + shown.text);
      assertOnScreen(shown, 'skipped line');
      assert(later.kind === 'partial' && later.mode === 'REPLAY', 'still up a second later: ' + JSON.stringify(later));
      assert(r.status.filter((x) => x.kind === 'partial').length === 1, 'said once: ' + JSON.stringify(r.status));
      assert(r.fed.length === N && new Set(r.fed).size === N, `every packet the server answered, once: ${r.fed.length}/${N}`);
    });
  }
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
