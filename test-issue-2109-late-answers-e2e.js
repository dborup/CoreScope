#!/usr/bin/env node
/* #2109 — RF Health and Nodes: a late answer of an older request never
 * replaces the range or region chosen after it.
 *
 * Against the real Go server. Every request the check is about is held
 * with a Playwright route and answered by the test, in the order the case
 * needs, so a slow old answer, a slow old failure, A -> B -> A and leaving
 * while a request is in flight are reproduced exactly. Each answer carries
 * a marker; a MutationObserver records every marker the watched view ever
 * shows, so a later redraw cannot hide a wrong one.
 *
 * At 1280x800 (mouse) and 375x560 (touch), each case in a fresh context:
 *   RF Health (Analytics), /api/observers/metrics/summary held:
 *     R1 30d, then 24h: 30d's answer arrives last and is not drawn;
 *     R2 the same with 30d failing: no error line over 24h's rows;
 *     R3 24h -> 7d -> 24h: the second 24h asks nothing new (it joins the
 *        first request) and 7d's answer, arriving first, is not drawn;
 *     R4 a region pill (SFO) while "all regions" is in flight;
 *     R5 another tab, then leaving the page, while a range is in flight;
 *     R6 the detail panel the grid opens by itself (?observer=): 30d's
 *        detail answer (and, as a second case, its failure) arrives after
 *        24h's panel is drawn;
 *     R7 the panel's late answer after 7d was picked, while 7d's grid is
 *        still loading (no newer panel has opened yet);
 *     R8 cell A, then cell B: A's late panel answer is not drawn over B's;
 *     R9 (PR#2116 review F2) cell A, then 7d while A's panel is loading:
 *        A's answer is dropped, and when 7d's grid lists only B, lists
 *        nobody or fails, the panel goes back to "Select an observer"
 *        instead of "Loading detail…" for ever; when 7d lists A, the
 *        panel opens again for 7d;
 *   Nodes, /api/nodes (the list) held; answers are the real ones with a
 *   marker in front of every name:
 *     N1 a region pill (SFO) while "all regions" is in flight;
 *     N2 the same with the old request failing;
 *     N3 all -> SFO -> all: the second "all" asks nothing new (it joins
 *        the first request) and SFO's answer is not drawn;
 *     N4 leaving for Packets and coming back by a link to SFO while "all"
 *        is in flight;
 *     N5 (PR#2116 review F1) a cold page: an ADVERT through the page's real
 *        WebSocket (routed, still connected to the server) while the first
 *        list page is held. The refresh it starts supersedes the first load,
 *        which was the only one to build the table: the refresh builds it
 *        (tabs, rows), or shows its error line when it fails;
 *     N6 (F1) a role tab clicked while a favourite's fetch is held, then an
 *        ADVERT's refresh supersedes the tab's load: the new tab is marked.
 *     N7 (PR#2116 review N1) a region load that fails, then an ADVERT's
 *        refresh: the failing load drew the pane it owed, so the refresh
 *        refills the rows only; the pane and the focus in it stay.
 * Each case also counts the requests: one per choice, none extra.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2109-late-answers-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const COLD_MS = 30000;
const OBS = 'obs2109aabbccdd';
const OBS2 = 'obs2109eeff0011';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [
  { name: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, touch: false },
  { name: '375x560 touch', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, touch: true },
];

// A real click (mouse) or finger tap (touch) on sel.
async function press(page, sel, touch) {
  await page.locator(sel).first().scrollIntoViewIfNeeded();
  if (touch) { await tapWhenSettled(page, sel, { minHeight: 44 }); return; }
  await page.click(sel);
}

// Holds every request that match(url) accepts. Each one is queued as
// { url, answer(body), fail(status), pass(edit) } until the test answers it.
async function hold(page, match) {
  const reqs = [];
  const waiters = [];
  await page.route((url) => match(url), (route) => {
    const url = new URL(route.request().url());
    let settled;
    const done = new Promise((r) => { settled = r; });
    reqs.push({
      url, done,
      answer: async (body) => { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }); settled(); },
      fail: async (status) => { await route.fulfill({ status: status || 500, contentType: 'application/json', body: '{"error":"held 2109"}' }); settled(); },
      // The server's real answer, changed by edit(json).
      pass: async (edit) => {
        const res = await route.fetch();
        const json = await res.json();
        await route.fulfill({ response: res, body: JSON.stringify(edit ? edit(json) : json) });
        settled();
      },
    });
    waiters.splice(0).forEach((w) => w());
  });
  return {
    reqs,
    // The first request that pred(url) accepts, once it has come.
    async find(pred, what) {
      const deadline = Date.now() + 10000;
      for (;;) {
        const r = reqs.find((q) => pred(q.url));
        if (r) return r;
        if (Date.now() > deadline) throw new Error((what || 'request') + ' never came (' + reqs.map((q) => q.url.search).join(' ') + ')');
        await new Promise((res) => { waiters.push(res); setTimeout(res, 200); });
      }
    },
    async nth(i) {
      const deadline = Date.now() + 10000;
      while (reqs.length <= i) {
        if (Date.now() > deadline) throw new Error('request #' + (i + 1) + ' never came (' + reqs.length + ' so far: ' + reqs.map((r) => r.url.search).join(' ') + ')');
        await new Promise((r) => { waiters.push(r); setTimeout(r, 200); });
      }
      return reqs[i];
    },
  };
}

// Waits for the boot theme-refresh (memory of #1248: the one after the
// customizer's init), so the case's own clicks and answers come after it.
// A refresh while the first request is held joins it (api() dedups).
const bootRefreshed = (page) => page.waitForFunction(() => window.__bootRefreshed2109 === true, null, { timeout: COLD_MS });

// Lets answers land and the page draw them.
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 400))));

// From now on, record each marker in `marks` that the element sel shows at
// any moment. stop() returns the markers seen.
async function watch(page, sel, marks) {
  await page.evaluate(({ sel, marks }) => {
    const seen = window.__seen2109 = new Set();
    const check = () => {
      const el = document.querySelector(sel);
      const text = el ? el.textContent : '';
      for (const m of marks) if (text.indexOf(m) >= 0) seen.add(m);
    };
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.__stop2109 = () => { mo.disconnect(); check(); return [...seen]; };
  }, { sel, marks });
  return { stop: () => page.evaluate(() => window.__stop2109()) };
}
const textOf = (page, sel) => page.evaluate((sel) => { const el = document.querySelector(sel); return el ? el.textContent : ''; }, sel);
const waitText = (page, sel, text) => page.waitForFunction(({ sel, text }) => {
  const el = document.querySelector(sel);
  return el && el.textContent.indexOf(text) >= 0;
}, { sel, text }, { timeout: 10000 });

// ── RF Health answers ────────────────────────────────────────────────
function summary(tag) {
  const obs = (id, name) => ({
    observer_id: id, observer_name: name, sparkline: [-110, -108, -109, -107],
    current_noise_floor: -109, avg_noise_floor_24h: -108.5, max_noise_floor_24h: -107,
    battery_mv: null, sample_count: 4, tx_airtime_pct_1h: null, rx_airtime_pct_1h: null,
  });
  return { duty_cycle_warn_pct: 10, observers: [obs(OBS, tag + '-obs'), obs(OBS2, tag + '-two')] };
}
function detail(tag) {
  const t0 = Date.now() - 3 * 3600000;
  return {
    observer_name: tag + '-detail', reboots: [],
    metrics: [0, 1, 2, 3].map((i) => ({ timestamp: new Date(t0 + i * 3600000).toISOString(), noise_floor: -110 + i })),
  };
}
const isSummary = (url) => url.pathname === '/api/observers/metrics/summary';
const isDetail = (url) => url.pathname === '/api/observers/' + OBS + '/metrics' || url.pathname === '/api/observers/' + OBS2 + '/metrics';
const detailOf = (id) => (url) => url.pathname === '/api/observers/' + id + '/metrics';
const GRID = '#rfHealthGrid', DETAIL = '#rfHealthDetail';
const rangeBtn = (r) => `.rf-range-btn[data-range="${r}"]`;

// ── Nodes answers ────────────────────────────────────────────────────
const isNodeList = (url) => url.pathname === '/api/nodes';
const tagNames = (tag) => (json) => {
  (json.nodes || []).forEach((n) => { n.name = tag + ' ' + (n.name || n.public_key.slice(0, 8)); });
  return json;
};
const LIST = '#nodesLeft';

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2109 a late answer never replaces a later choice, against ${BASE} ===\n`);

  async function newPage(vp, opts) {
    const ctx = await browser.newContext(vp.opts);
    // opts.ws: the page's WebSocket goes through a route that stays
    // connected to the server; advert(msg) sends one more message to the page.
    const sockets = [];
    if (opts && opts.ws) await ctx.routeWebSocket(/.*/, (ws) => { ws.connectToServer(); sockets.push(ws); });
    if (opts && opts.init) await ctx.addInitScript(opts.init.fn, opts.init.arg);
    // The boot theme-refresh (after the customizer's init) redraws the open
    // view and, on RF Health, loads it again; see bootRefreshed().
    await ctx.addInitScript(() => {
      window.addEventListener('theme-refresh', () => {
        const c = window._customizerV2;
        if (c && c.initDone) window.__bootRefreshed2109 = true;
      });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const advert = async (pubKey, name) => {
      const deadline = Date.now() + COLD_MS;
      while (!sockets.length) {
        if (Date.now() > deadline) throw new Error('the page opened no WebSocket');
        await new Promise((r) => setTimeout(r, 100));
      }
      sockets[sockets.length - 1].send(JSON.stringify({ type: 'packet', data: {
        packet: { payload_type: 4, timestamp: new Date().toISOString() },
        decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { pubKey, name } },
      } }));
    };
    return { ctx, page, errors, advert };
  }

  try {
    for (const vp of VIEWPORTS) {
      const T = vp.touch;

      await step(`${vp.name} R1: RF Health 30d, then 24h — 30d's late answer is not drawn`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const sum = await hold(page, isSummary);
        await page.goto(`${BASE}/#/analytics?tab=rf-health&range=30d`, { timeout: COLD_MS });
        const r30 = await sum.nth(0);
        await bootRefreshed(page);
        assert(r30.url.searchParams.get('window') === '30d', 'first load asks for 30d: ' + r30.url.search);
        await press(page, rangeBtn('24h'), T);
        const r24 = await sum.nth(1);
        assert(r24.url.searchParams.get('window') === '24h', 'the button asks for 24h: ' + r24.url.search);
        await r24.answer(summary('W24h'));
        await waitText(page, GRID, 'W24h-obs');
        const w = await watch(page, GRID, ['W30d', 'Failed']);
        await r30.answer(summary('W30d'));
        await r30.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the grid showed ' + seen.join(', ') + ' under 24h');
        assert((await textOf(page, GRID)).indexOf('W24h-obs') >= 0, '24h stays drawn');
        assert(await page.locator(rangeBtn('24h') + '.active').count() === 1, 'the 24h button stays active');
        assert(!/range=30d/.test(await page.evaluate(() => location.hash)), 'the URL does not say 30d');
        assert(sum.reqs.length === 2, 'one request per choice: ' + sum.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} R2: RF Health 30d failing after 24h is drawn — no error line`, async () => {
        const { ctx, page } = await newPage(vp);
        const sum = await hold(page, isSummary);
        await page.goto(`${BASE}/#/analytics?tab=rf-health&range=30d`, { timeout: COLD_MS });
        const r30 = await sum.nth(0);
        await bootRefreshed(page);
        await press(page, rangeBtn('24h'), T);
        await (await sum.nth(1)).answer(summary('W24h'));
        await waitText(page, GRID, 'W24h-obs');
        const w = await watch(page, GRID, ['Failed to load', 'RF health data could not be loaded']); // #2038 words
        await r30.fail(500);
        await r30.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the old failure drew an error line over 24h');
        assert((await textOf(page, GRID)).indexOf('W24h-obs') >= 0, '24h stays drawn');
        await ctx.close();
      });

      await step(`${vp.name} R3: RF Health 24h -> 7d -> 24h — 7d's late answer is not drawn, and no extra request`, async () => {
        const { ctx, page } = await newPage(vp);
        const sum = await hold(page, isSummary);
        await page.goto(`${BASE}/#/analytics?tab=rf-health`, { timeout: COLD_MS });
        const a = await sum.nth(0);
        await bootRefreshed(page);
        await press(page, rangeBtn('7d'), T);
        const b = await sum.nth(1);
        assert(b.url.searchParams.get('window') === '7d', 'the button asks for 7d: ' + b.url.search);
        await press(page, rangeBtn('24h'), T);
        await page.waitForFunction(() => !/range=/.test(location.hash));
        await settle(page);
        // The second 24h joins the first, still in flight (api() dedups):
        // equality of the filter alone would let 7d's answer through.
        assert(sum.reqs.length === 2, 'the second 24h asks nothing new: ' + sum.reqs.map((r) => r.url.search).join(' '));
        const w = await watch(page, GRID, ['Seven']);
        await b.answer(summary('Seven'));
        await b.done; await settle(page);
        await a.answer(summary('Day'));
        await waitText(page, GRID, 'Day-obs');
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, '7d\'s answer was drawn under 24h');
        assert(await page.locator(rangeBtn('24h') + '.active').count() === 1, 'the 24h button stays active');
        assert(sum.reqs.length === 2, 'no extra request: ' + sum.reqs.length);
        await ctx.close();
      });

      await step(`${vp.name} R4: RF Health region SFO while "all regions" is in flight`, async () => {
        const { ctx, page } = await newPage(vp);
        const sum = await hold(page, isSummary);
        await page.goto(`${BASE}/#/analytics?tab=rf-health`, { timeout: COLD_MS });
        const all = await sum.nth(0);
        await bootRefreshed(page);
        assert(!all.url.searchParams.get('region'), 'first load is for all regions: ' + all.url.search);
        await press(page, '#analyticsRegionFilter [data-region="SFO"]', T);
        const sfo = await sum.nth(1);
        assert(sfo.url.searchParams.get('region') === 'SFO', 'the pill asks for SFO: ' + sfo.url.search);
        await sfo.answer(summary('Sfo'));
        await waitText(page, GRID, 'Sfo-obs');
        const w = await watch(page, GRID, ['AllRegions']);
        await all.answer(summary('AllRegions'));
        await all.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the all-regions answer was drawn under SFO');
        assert(sum.reqs.length === 2, 'one request per choice: ' + sum.reqs.length);
        await ctx.close();
      });

      await step(`${vp.name} R5: RF Health answers after another tab, then after leaving the page, draw nothing`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const sum = await hold(page, isSummary);
        await page.goto(`${BASE}/#/analytics?tab=rf-health`, { timeout: COLD_MS });
        const first = await sum.nth(0);
        await bootRefreshed(page);
        await press(page, '.tab-btn[data-tab="clock-health"]', T);
        await page.waitForFunction(() => /tab=clock-health/.test(location.hash));
        const w = await watch(page, '#analyticsContent', ['LateTab']);
        await first.answer(summary('LateTab'));
        await first.done; await settle(page);
        let seen = await w.stop();
        assert(seen.length === 0, 'RF Health drew into the Clock Health tab');
        assert(await page.locator('#analyticsContent .rf-cell').count() === 0, 'no RF cell in another tab');
        // Back to RF Health, then away from Analytics while it loads.
        await press(page, '.tab-btn[data-tab="rf-health"]', T);
        const second = await sum.nth(1);
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForSelector('#nodesLeft', { timeout: COLD_MS });
        const w2 = await watch(page, 'body', ['LatePage']);
        await second.answer(summary('LatePage'));
        await second.done; await settle(page);
        seen = await w2.stop();
        assert(seen.length === 0, 'RF Health drew after the page was left');
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      for (const failOld of [false, true]) {
        await step(`${vp.name} R6: RF Health detail panel — 30d's late detail ${failOld ? 'failure' : 'answer'} is not drawn over 24h's`, async () => {
          const { ctx, page } = await newPage(vp);
          const sum = await hold(page, isSummary);
          const det = await hold(page, isDetail);
          await page.goto(`${BASE}/#/analytics?tab=rf-health&range=30d&observer=${OBS}`, { timeout: COLD_MS });
          const s30 = await sum.nth(0);
          await bootRefreshed(page);
          await s30.answer(summary('W30d'));
          // The grid opens the panel by itself: a detail request over ~30 days.
          const sinceH = (u) => (Date.now() - Date.parse(u.searchParams.get('since'))) / 3600000;
          await det.find((u) => sinceH(u) > 700, '30d detail');
          await press(page, rangeBtn('24h'), T);
          await (await sum.nth(1)).answer(summary('W24h'));
          const d24 = await det.find((u) => sinceH(u) < 25, '24h detail');
          await d24.answer(detail('D24h'));
          await waitText(page, DETAIL, 'D24h-detail');
          const w = await watch(page, DETAIL, ['D30d', 'Failed to load detail']);
          const old = det.reqs.filter((r) => r !== d24);
          for (const d of old) { if (failOld) await d.fail(500); else await d.answer(detail('D30d')); }
          await Promise.all(old.map((d) => d.done)); await settle(page);
          const seen = await w.stop();
          assert(seen.length === 0, 'the panel showed ' + seen.join(', ') + ' under 24h');
          assert((await textOf(page, DETAIL)).indexOf('D24h-detail') >= 0, '24h\'s panel stays');
          assert(sum.reqs.length === 2 && det.reqs.length === 2, 'no extra request: ' + sum.reqs.length + ' summaries, ' + det.reqs.length + ' details');
          await ctx.close();
        });
      }

      await step(`${vp.name} R7: RF Health detail panel — its late answer after a newer range was picked (still loading) is not drawn`, async () => {
        const { ctx, page } = await newPage(vp);
        const sum = await hold(page, isSummary);
        const det = await hold(page, isDetail);
        await page.goto(`${BASE}/#/analytics?tab=rf-health&range=30d&observer=${OBS}`, { timeout: COLD_MS });
        const s30 = await sum.nth(0);
        await bootRefreshed(page);
        await s30.answer(summary('W30d'));
        await det.nth(0);
        await press(page, rangeBtn('7d'), T);
        await sum.nth(1); // 7d's grid is still loading: no new panel yet
        const w = await watch(page, DETAIL, ['D30d']);
        // Every 30d panel request (master opened one per grid draw).
        const old = det.reqs.slice();
        for (const d of old) await d.answer(detail('D30d'));
        await Promise.all(old.map((d) => d.done)); await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, '30d\'s panel was drawn after 7d was picked');
        await ctx.close();
      });

      await step(`${vp.name} R8: RF Health detail panel — cell A, then cell B: A's late answer is not drawn`, async () => {
        const { ctx, page } = await newPage(vp);
        const sum = await hold(page, isSummary);
        const det = await hold(page, isDetail);
        await page.goto(`${BASE}/#/analytics?tab=rf-health`, { timeout: COLD_MS });
        const s0 = await sum.nth(0);
        await bootRefreshed(page);
        await s0.answer(summary('Grid'));
        await waitText(page, GRID, 'Grid-two');
        await press(page, `.rf-cell[data-observer="${OBS}"]`, T);
        const dA = await det.find(detailOf(OBS), 'A\'s detail');
        await press(page, `.rf-cell[data-observer="${OBS2}"]`, T);
        const dB = await det.find(detailOf(OBS2), 'B\'s detail');
        await dB.answer(detail('CellB'));
        await waitText(page, DETAIL, 'CellB-detail');
        const w = await watch(page, DETAIL, ['CellA']);
        await dA.answer(detail('CellA'));
        await dA.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'A\'s panel was drawn over B\'s');
        assert(/observer=obs2109eeff0011/.test(await page.evaluate(() => location.hash)), 'the URL names B');
        assert(det.reqs.length === 2, 'one detail request per click: ' + det.reqs.length);
        await ctx.close();
      });

      // PR#2116 review F2. Each variant: how 7d's grid answers.
      const R9 = [
        { name: '7d lists only B', answer: (r) => r.answer({ duty_cycle_warn_pct: 10, observers: summary('Seven').observers.filter((o) => o.observer_id === OBS2) }), gridText: 'Seven-two' },
        { name: '7d lists nobody', answer: (r) => r.answer({ duty_cycle_warn_pct: 10, observers: [] }), gridText: 'No RF metrics' },
        // #2038: the failure is a Retry notice in the grid, in its own words.
        { name: '7d fails', answer: (r) => r.fail(500), gridText: 'RF health data could not be loaded', keepsRange: true },
        { name: '7d lists A again', answer: (r) => r.answer(summary('Seven')), gridText: 'Seven-obs', reopens: true },
      ];
      for (const v of R9) {
        await step(`${vp.name} R9: RF Health detail panel — cell A, then 7d while A's panel loads; ${v.name}: ${v.reopens ? 'the panel opens again for 7d' : 'the panel goes back to its empty state'}`, async () => {
          const { ctx, page, errors } = await newPage(vp);
          const sum = await hold(page, isSummary);
          const det = await hold(page, isDetail);
          await page.goto(`${BASE}/#/analytics?tab=rf-health`, { timeout: COLD_MS });
          const s0 = await sum.nth(0);
          await bootRefreshed(page);
          await s0.answer(summary('Grid'));
          await waitText(page, GRID, 'Grid-two');
          await press(page, `.rf-cell[data-observer="${OBS}"]`, T);
          const dA = await det.find(detailOf(OBS), 'A\'s detail');
          await waitText(page, DETAIL, 'Loading detail');
          await press(page, rangeBtn('7d'), T);
          const s7 = await sum.nth(1);
          assert(s7.url.searchParams.get('window') === '7d', 'the button asks for 7d: ' + s7.url.search);
          const w = await watch(page, DETAIL, ['CellA24h']);
          await dA.answer(detail('CellA24h')); // 24h's panel: dropped
          await dA.done; await settle(page);
          await v.answer(s7);
          await s7.done;
          await waitText(page, GRID, v.gridText);
          if (v.reopens) {
            const d7 = await det.nth(1);
            assert(detailOf(OBS)(d7.url), 'the panel asks for A again: ' + d7.url.pathname);
            await d7.answer(detail('CellA7d'));
            await waitText(page, DETAIL, 'CellA7d-detail');
          }
          await settle(page);
          const seen = await w.stop();
          assert(seen.length === 0, '24h\'s panel was drawn under 7d');
          const text = await textOf(page, DETAIL);
          assert(text.indexOf('Loading detail') < 0, 'the panel still says "Loading detail…"');
          if (v.keepsRange) {
            // The notice replaces the grid, not the tab: the window can still be changed.
            assert(await page.locator(rangeBtn('7d')).count() === 1, 'the range buttons are gone after the failure');
          }
          if (!v.reopens) {
            assert(text.indexOf('Select an observer to view details') >= 0, 'the panel is back to its empty state: ' + text.slice(0, 80));
            assert(det.reqs.length === 1, 'no new detail request: ' + det.reqs.length);
          } else {
            assert(det.reqs.length === 2, 'one new detail request, for 7d: ' + det.reqs.length);
          }
          // The choice stays: 7d, and A named in the URL.
          const hash = await page.evaluate(() => location.hash);
          assert(/range=7d/.test(hash) && hash.indexOf('observer=' + OBS) >= 0, 'the URL keeps 7d and A: ' + hash);
          assert(await page.locator(rangeBtn('7d') + '.active').count() === 1, 'the 7d button stays active');
          assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
          await ctx.close();
        });
      }

      await step(`${vp.name} N1: Nodes region SFO while "all regions" is in flight`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const list = await hold(page, isNodeList);
        await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
        const all = await list.nth(0);
        await bootRefreshed(page);
        assert(!all.url.searchParams.get('region'), 'first load is for all regions: ' + all.url.search);
        await press(page, '#nodesRegionFilter [data-region="SFO"]', T);
        const sfo = await list.nth(1);
        assert(sfo.url.searchParams.get('region') === 'SFO', 'the pill asks for SFO: ' + sfo.url.search);
        await sfo.pass(tagNames('SfoTag'));
        await waitText(page, LIST, 'SfoTag');
        const counts = await textOf(page, '#nodeCounts');
        const w = await watch(page, LIST, ['AllTag']);
        await all.pass(tagNames('AllTag'));
        await all.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the all-regions list was drawn under SFO');
        assert(await textOf(page, '#nodeCounts') === counts, 'the counts stay SFO\'s');
        const cached = await page.evaluate(() => (window._nodesGetAllNodes() || []).map((n) => n.name));
        assert(cached.length > 0 && cached.every((n) => n.indexOf('SfoTag') === 0), 'the cached list is SFO\'s');
        assert(list.reqs.length === 2, 'one request per choice: ' + list.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} N2: Nodes "all regions" failing after SFO is drawn — no error line`, async () => {
        const { ctx, page } = await newPage(vp);
        const list = await hold(page, isNodeList);
        await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
        const all = await list.nth(0);
        await bootRefreshed(page);
        await press(page, '#nodesRegionFilter [data-region="SFO"]', T);
        await (await list.nth(1)).pass(tagNames('SfoTag'));
        await waitText(page, LIST, 'SfoTag');
        const w = await watch(page, LIST, ['Failed to load nodes']);
        await all.fail(500);
        await all.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the old failure drew an error line over SFO');
        assert((await textOf(page, LIST)).indexOf('SfoTag') >= 0, 'SFO stays drawn');
        await ctx.close();
      });

      await step(`${vp.name} N3: Nodes all -> SFO -> all — SFO's late answer is not drawn, and no extra request`, async () => {
        const { ctx, page } = await newPage(vp);
        const list = await hold(page, isNodeList);
        await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
        const all = await list.nth(0);
        await bootRefreshed(page);
        await press(page, '#nodesRegionFilter [data-region="SFO"]', T);
        const sfo = await list.nth(1);
        await press(page, '#nodesRegionFilter [data-region="SFO"]', T); // off again: all regions
        await page.waitForFunction(() => !/region=/.test(location.hash));
        await settle(page);
        assert(list.reqs.length === 2, 'the second "all" joins the first request: ' + list.reqs.map((r) => r.url.search).join(' '));
        const w = await watch(page, LIST, ['SfoTag']);
        await sfo.pass(tagNames('SfoTag'));
        await sfo.done; await settle(page);
        await all.pass(tagNames('AllTag'));
        await waitText(page, LIST, 'AllTag');
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'SFO\'s list was drawn under all regions');
        assert(list.reqs.length === 2, 'no extra request: ' + list.reqs.length);
        await ctx.close();
      });

      await step(`${vp.name} N4: Nodes — leaving for Packets and coming back by a link to SFO while "all" is in flight`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const list = await hold(page, isNodeList);
        await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
        const all = await list.nth(0);
        await bootRefreshed(page);
        await page.evaluate(() => { location.hash = '#/packets'; });
        await page.waitForFunction(() => !document.getElementById('nodesLeft'));
        await page.evaluate(() => { location.hash = '#/nodes?region=SFO'; });
        const sfo = await list.nth(1);
        assert(sfo.url.searchParams.get('region') === 'SFO', 'the link asks for SFO: ' + sfo.url.search);
        await sfo.pass(tagNames('SfoTag'));
        await waitText(page, LIST, 'SfoTag');
        const w = await watch(page, LIST, ['AllTag']);
        await all.pass(tagNames('AllTag'));
        await all.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the left page\'s list was drawn into the new one');
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      // PR#2116 review F1. The advert's refresh comes after the page's
      // 5 s debounce (debouncedOnWS), so each case waits for its request.
      for (const refreshFails of [false, true]) {
        await step(`${vp.name} N5: Nodes cold page — an ADVERT while the first list page is held; the refresh ${refreshFails ? 'fails: its error line is shown' : 'builds the table'}`, async () => {
          const { ctx, page, errors, advert } = await newPage(vp, { ws: true });
          const list = await hold(page, isNodeList);
          await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
          const first = await list.nth(0);
          await bootRefreshed(page);
          await advert('ab'.repeat(32), 'Advert2116');
          const refresh = await list.nth(1); // the advert's refresh, after the debounce
          assert(list.reqs.length === 2, 'the advert asks once: ' + list.reqs.length);
          const w = await watch(page, LIST, ['OldTag']);
          if (refreshFails) {
            await refresh.fail(500);
            await refresh.done;
            await waitText(page, '#nodesBody', 'Failed to load nodes');
            await first.pass(tagNames('OldTag')); // the superseded first load
            await first.done;
          } else {
            await first.pass(tagNames('OldTag')); // the superseded first load answers first
            await first.done; await settle(page);
            await refresh.pass(tagNames('FreshTag'));
            await waitText(page, LIST, 'FreshTag');
          }
          await settle(page);
          const seen = await w.stop();
          assert(seen.length === 0, 'the superseded first load drew its list');
          assert(await page.locator('#nodeTabs .node-tab.active[data-tab="all"]').count() === 1, 'the role tabs are built, "All" marked');
          const rows = await page.locator('#nodesBody tr').count();
          if (refreshFails) {
            assert((await textOf(page, '#nodesBody')).indexOf('Failed to load nodes') >= 0, 'the error line stays');
            assert(rows === 1, 'only the error row: ' + rows);
          } else {
            assert(rows > 10, 'the rows are drawn: ' + rows);
            assert(await page.locator('#nodesBody tr:visible').count() > 0, 'a row is visible');
          }
          assert(await page.getAttribute('#nodesLeft', 'data-loaded') === 'true', 'the loaded state is set');
          assert(list.reqs.length === 2, 'no extra request: ' + list.reqs.length);
          assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
          await ctx.close();
        });
      }

      await step(`${vp.name} N6: Nodes — a role tab, then an ADVERT's refresh while the tab's favourite fetch is held: the new tab is marked`, async () => {
        const FAV = 'fe'.repeat(32); // a claimed node the list does not have
        const { ctx, page, errors, advert } = await newPage(vp, {
          ws: true,
          init: { fn: (pk) => { try { localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey: pk, name: 'Fav2116' }])); } catch (e) { /* private mode */ } }, arg: FAV },
        });
        const favs = await hold(page, (u) => u.pathname === '/api/nodes/' + FAV);
        await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
        // The first load's favourite fetch fails (api() keeps no failure),
        // so the tab's load asks again, and that request is held.
        await (await favs.nth(0)).fail(404);
        await page.waitForSelector('#nodesBody tr', { timeout: COLD_MS });
        await bootRefreshed(page);
        await settle(page);
        await press(page, '.node-tab[data-tab="repeater"]', T);
        const favTab = await favs.nth(1);
        // An advert for a listed node: updated in place, the refresh asks
        // for no list and joins the held favourite fetch.
        const known = await page.evaluate(() => window._nodesGetAllNodes()[0].public_key);
        await advert(known, 'Known2116');
        // The refresh starts when the advert's 5 s debounce runs; it asks
        // for nothing new, so there is no request to wait for.
        await page.waitForTimeout(6500);
        await favTab.fail(404);
        await favTab.done; await settle(page);
        assert(await page.locator('.node-tab.active').count() === 1, 'one tab is marked');
        assert(await page.locator('.node-tab.active[data-tab="repeater"]').count() === 1,
          'Repeaters is marked: ' + await page.evaluate(() => [...document.querySelectorAll('.node-tab.active')].map((b) => b.dataset.tab).join()));
        const roles = await page.evaluate(() => [...new Set(window._nodesGetAllNodes().filter((n) => document.querySelector('#nodesBody tr[data-key="' + n.public_key + '"]')).map((n) => n.role))]);
        assert(roles.length === 0 || (roles.length === 1 && roles[0] === 'repeater'), 'only repeaters listed: ' + roles.join());
        assert(favs.reqs.length === 2, 'the refresh joined the held favourite fetch: ' + favs.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      // PR#2116 review N1. A full load that fails draws the pane it owes, so
      // the ADVERT refresh after it refills the rows and leaves the pane (and
      // the focus in it) alone, as on master.
      await step(`${vp.name} N7: Nodes — a region load fails, then an ADVERT's refresh: the rows are refilled, the pane and its focus stay`, async () => {
        const { ctx, page, errors, advert } = await newPage(vp, { ws: true });
        const list = await hold(page, isNodeList);
        await page.goto(`${BASE}/#/nodes`, { timeout: COLD_MS });
        await (await list.nth(0)).pass();
        await page.waitForSelector('#nodesBody tr', { timeout: COLD_MS });
        await bootRefreshed(page);
        await settle(page);
        await press(page, '#nodesRegionFilter [data-region="SFO"]', T);
        const sfo = await list.nth(1);
        assert(sfo.url.searchParams.get('region') === 'SFO', 'the pill asks for SFO: ' + sfo.url.search);
        await sfo.fail(500);
        await sfo.done;
        await waitText(page, '#nodesBody', 'Failed to load nodes');
        await settle(page);
        // The visitor goes on in the pane: the Last heard menu has the focus.
        await page.evaluate(() => {
          window.__pane2116 = { sel: document.getElementById('nodeLastHeard'), tabs: document.getElementById('nodeTabs') };
          window.__pane2116.sel.focus();
        });
        await advert('cd'.repeat(32), 'Owed2116');
        const refresh = await list.nth(2); // after the page's 5 s debounce
        assert(refresh.url.searchParams.get('region') === 'SFO', 'the refresh asks for SFO: ' + refresh.url.search);
        await refresh.pass(tagNames('BackTag'));
        await waitText(page, LIST, 'BackTag');
        await settle(page);
        const st = await page.evaluate(() => ({
          sel: window.__pane2116.sel === document.getElementById('nodeLastHeard'),
          tabs: window.__pane2116.tabs === document.getElementById('nodeTabs'),
          focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '',
        }));
        assert(st.sel && st.tabs, 'the refresh rebuilt the pane (menu kept: ' + st.sel + ', tabs kept: ' + st.tabs + ')');
        assert(st.focus === 'nodeLastHeard', 'the focus stays on the Last heard menu: ' + st.focus);
        assert(await page.locator('#nodesBody tr').count() > 0, 'the rows are drawn');
        assert(list.reqs.length === 3, 'no extra request: ' + list.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
