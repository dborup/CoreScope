#!/usr/bin/env node
/* #2112 — Scopes, Live and Compare: a late answer of an older request never
 * replaces the selection made after it.
 *
 * Against the real Go server. Every request the check is about is held
 * with a Playwright route and answered by the test, in the order the case
 * needs: a slow old answer, a slow old failure, A -> B -> A and leaving
 * while a request is in flight. Each answer carries a marker; a
 * MutationObserver records every marker the watched view ever shows, so a
 * later redraw cannot hide a wrong one. Only the real controls are used:
 * the window buttons, a map marker, the panel's close button, the
 * observer, reference and window pickers, the mode toggle, links.
 *
 * At 1280x800 (mouse) and 375x560 (touch), each case in a fresh context:
 *   Scopes (Analytics), /api/scope-stats and /api/analytics/hop-depth held:
 *     S1 7d, then 24h: 7d's stats answer arrives last;
 *     S2 7d's Flood-containment (hop-depth) answer arrives last;
 *     S3 7d's stats request fails after 24h is drawn;
 *     S4 24h -> 7d -> 24h: 7d answers first; the spinner stays on;
 *     S5 leaving for Packets and coming back by a link to 24h;
 *     S6 the 60 s refresh (page.clock) still in flight when 7d is picked;
 *     S7 24h picked while 7d waits on the area names (/api/config/areas);
 *     S8 24h picked while 7d waits on the node list (it joins 7d's request);
 *     S9 (PR#2119 review) 24h picked while 7d waits on the area names: 24h
 *        waits for the same answer and draws the region codes with their
 *        area names (it used to draw them without, and 7d no longer draws).
 *     S10 (PR#2119 review G3) the area names fail: 24h draws the region
 *        codes without them, and the next load (1h) asks again and draws
 *        them (the failure used to be kept for the tab's life).
 *   Live, the node panel (a map marker), /api/nodes/<key>[/paths] held:
 *     L1 node A, then node B: A's "Paths Through" answer arrives last;
 *     L2 the same, A's paths request failing; and A's node request failing;
 *     L3 A -> B -> A: B's paths answer arrives last;
 *     L4 the panel closed while A's paths are in flight;
 *     L5 leaving for Packets and back, then node B (PR#2119 review G1:
 *        every marker press waits until the map has stopped moving).
 *   Compare, two observers (/api/packets?observer=) held:
 *     C1 A changed while the first comparison is in flight;
 *     C2 the same, the first comparison failing;
 *     C3 A -> Z -> A: Z's comparison arrives last;
 *     C4 the mode toggle to "reference" while a comparison is in flight;
 *     C9 leaving for Observers and coming back to an empty Compare page;
 *   Compare, one reference (/api/analytics/observer-comparison) held:
 *     C5 reference changed: the old answer arrives first and neither shows
 *        nor stops the spinner;
 *     C6 window changed: the old answer arrives last, then as a failure;
 *     C7 reference cleared while a request is in flight (its answer is not
 *        kept for the next reference either);
 *     C8 X -> Y -> X: Y's answer arrives last;
 *     C10 (PR#2119 review) a one-observer list and a stale ref= link: the
 *        only observer is picked while the stale request is in flight: its
 *        "no other observers" line is shown, not "Comparing observers…";
 *     C11 (PR#2119 review) the mode toggle to "two observers" while a
 *        reference request is in flight: its spinner does not stay.
 * Each case also counts the requests: one per choice, none extra.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2112-late-answers-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const COLD_MS = 30000;
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (ONLY && !ONLY.test(name)) return;
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [
  { name: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, touch: false },
  { name: '375x560 touch', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, touch: true },
];

// A real click (mouse) or finger tap (touch) on sel; a tap only once the
// control is what a finger at its middle would hit (not the bottom nav).
async function press(page, sel, touch) {
  if (touch) { await tapWhenSettled(page, sel, { minHeight: 24 }); return; }
  await page.locator(sel).first().scrollIntoViewIfNeeded();
  await page.click(sel);
}
// A real choice in a native <select>.
async function choose(page, sel, value) {
  await page.locator(sel).scrollIntoViewIfNeeded();
  await page.selectOption(sel, value);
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
      fail: async (status) => { await route.fulfill({ status: status || 500, contentType: 'application/json', body: '{"error":"held 2112"}' }); settled(); },
      pass: async (edit) => {
        const res = await route.fetch();
        const json = await res.json();
        await route.fulfill({ response: res, body: JSON.stringify(edit ? edit(json) : json) });
        settled();
      },
    });
    waiters.splice(0).forEach((w) => w());
  });
  const wait = () => new Promise((r) => { waiters.push(r); setTimeout(r, 200); });
  return {
    reqs,
    async nth(i) {
      const deadline = Date.now() + 10000;
      while (reqs.length <= i) {
        if (Date.now() > deadline) throw new Error('request #' + (i + 1) + ' never came (' + reqs.length + ' so far: ' + reqs.map((r) => r.url.pathname + r.url.search).join(' ') + ')');
        await wait();
      }
      return reqs[i];
    },
    // Request #i if it comes within ms, else null (an old load that stops
    // asks for nothing more; one that goes on must be answered).
    async maybe(i, ms) {
      const deadline = Date.now() + (ms || 1500);
      while (reqs.length <= i && Date.now() < deadline) await wait();
      return reqs[i] || null;
    },
  };
}

const bootRefreshed = (page) => page.waitForFunction(() => window.__bootRefreshed2112 === true, null, { timeout: COLD_MS });
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 400))));

// From now on, record each marker in `marks` that the element sel shows at
// any moment. stop() returns the markers seen.
async function watch(page, sel, marks) {
  await page.evaluate(({ sel, marks }) => {
    const seen = window.__seen2112 = new Set();
    const check = () => {
      for (const el of document.querySelectorAll(sel)) {
        for (const m of marks) if (el.textContent.indexOf(m) >= 0) seen.add(m);
      }
    };
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.__stop2112 = () => { mo.disconnect(); check(); return [...seen]; };
  }, { sel, marks });
  return { stop: () => page.evaluate(() => window.__stop2112()) };
}
const textOf = (page, sel) => page.evaluate((sel) => { const el = document.querySelector(sel); return el ? el.textContent : ''; }, sel);
const waitText = (page, sel, text) => page.waitForFunction(({ sel, text }) => {
  const el = document.querySelector(sel);
  return el && el.textContent.indexOf(text) >= 0;
}, { sel, text }, { timeout: 10000 });

// ── Scopes ───────────────────────────────────────────────────────────
// Each window's answer carries its own Transport Total and sample count.
const MARK = { '1h': 611, '24h': 124, '7d': 917 };
const isStats = (url) => url.pathname === '/api/scope-stats';
const isHop = (url) => url.pathname === '/api/analytics/hop-depth';
const statsEdit = (w) => (json) => {
  json.summary = { transportTotal: MARK[w], scoped: 0, unscoped: 0, unknownScope: 0 };
  json.configuredRegions = MARK[w]; json.unusedRegions = []; // Highlights: "917 / 917"
  return json;
};
const isAreas = (url) => url.pathname === '/api/config/areas';
const isNodePage = (url) => url.pathname === '/api/nodes' && url.searchParams.get('offset') === '0' && url.searchParams.get('limit') === '500' && url.search.indexOf('region') < 0;
const hopBody = (w) => ({ window: w, scopedHopDepth: [], unscopedHopDepth: [{ hops: 3, count: MARK[w] }], timeSeries: [] });
const CARDS = '#scopes-cards', HOP = '#scopes-hop-depth', SPIN = '#scopes-loading', HIGH = '#scopes-highlights';
const SCOPES_ALL = `${CARDS}, ${HIGH}, ${HOP}`;
const winBtn = (w) => `#scopes-panel-overview [data-win="${w}"]`;
const spinnerShown = (page) => page.evaluate((sel) => { const el = document.querySelector(sel); return !!el && el.style.display !== 'none'; }, SPIN);
// Answers window w's stats request and then its hop-depth request.
async function answerScopes(stats, hop, si, hi, w) {
  const s = await stats.nth(si);
  assert(s.url.searchParams.get('window') === w, 'stats request #' + (si + 1) + ' is for ' + w + ': ' + s.url.search);
  await s.pass(statsEdit(w));
  const h = await hop.nth(hi);
  assert(h.url.searchParams.get('window') === w, 'hop-depth request #' + (hi + 1) + ' is for ' + w + ': ' + h.url.search);
  await h.answer(hopBody(w));
}

// ── Live ─────────────────────────────────────────────────────────────
const isPaths = (url) => /^\/api\/nodes\/[^/]+\/paths$/.test(url.pathname);
const isNodeOne = (url) => /^\/api\/nodes\/[^/]+$/.test(url.pathname) && url.pathname !== '/api/nodes/search';
const keyOf = (url) => decodeURIComponent(url.pathname.split('/')[3]);
const pathsBody = (tag, total) => ({ totalPaths: total, paths: [{ hops: [{ prefix: 'ab', pubkey: null, name: tag + 'Hop' }], count: 1 }] });
const PANEL = '#nodeDetailContent';
// The centres of live-node markers a real pointer can hit right now, at
// least 12 px apart from `away` (the last marker pressed).
async function hittableMarkers(page, away) {
  return page.evaluate((away) => {
    const out = [];
    for (const el of document.querySelectorAll('#liveMap .live-node-marker')) {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 4 || y < 4 || x > innerWidth - 4 || y > innerHeight - 4) continue;
      const hit = document.elementFromPoint(x, y);
      if (!hit || hit.closest('.live-node-marker') !== el) continue;
      if (away && Math.hypot(x - away.x, y - away.y) < 12) continue;
      if (out.some((p) => Math.hypot(x - p.x, y - p.y) < 12)) continue;
      out.push({ x, y });
    }
    return out;
  }, away || null);
}
async function pressAt(page, p, touch) {
  if (touch) await page.touchscreen.tap(p.x, p.y);
  else await page.mouse.click(p.x, p.y);
}
// Presses a marker other than `away`; returns its centre.
// PR#2119 review G1: a Live map that was just mounted again (leaving and
// coming back) is still moving to its view, so a marker's centre can move
// away between reading it and pressing it. Two equal samples of the
// hittable markers, 250 ms apart, mean the map has stopped; at most 10 s.
async function stillMarkers(page, away) {
  const same = (a, b) => a.length === b.length &&
    a.every((p, i) => Math.abs(p.x - b[i].x) < 1 && Math.abs(p.y - b[i].y) < 1);
  let prev = await hittableMarkers(page, away);
  const deadline = Date.now() + 10000;
  for (;;) {
    await page.waitForTimeout(250);
    const cur = await hittableMarkers(page, away);
    if (cur.length && same(prev, cur)) return cur;
    if (Date.now() > deadline) {
      throw new Error('the Live map never stopped moving: ' + prev.length + ' then ' + cur.length +
        ' hittable markers, first at ' + JSON.stringify(prev[0] || null) + ' then ' + JSON.stringify(cur[0] || null));
    }
    prev = cur;
  }
}
async function pressMarker(page, touch, away) {
  await page.waitForSelector('#liveMap .live-node-marker');
  const ms = await stillMarkers(page, away);
  assert(ms.length, 'no live-node marker a pointer can hit');
  await pressAt(page, ms[0], touch);
  return ms[0];
}
// On a phone the open panel's backdrop covers the map: a visitor closes
// the panel first (its close button), as the backdrop itself would.
async function readyForNextMarker(page, touch) {
  const covered = await page.evaluate(() => {
    const b = document.getElementById('nodeDetailBackdrop');
    return !!b && getComputedStyle(b).display !== 'none';
  });
  if (covered) await press(page, '#nodeDetailClose', touch);
}

// ── Compare ──────────────────────────────────────────────────────────
const isPackets = (url) => url.pathname === '/api/packets' && url.searchParams.has('observer');
const isRef = (url) => url.pathname === '/api/analytics/observer-comparison';
const CONTENT = '#compareContent';
function packetsBody(prefix, n) {
  const now = Date.now();
  const packets = [];
  for (let i = 0; i < n; i++) {
    packets.push({ hash: prefix + String(i).padStart(4, '0'), timestamp: new Date(now - i * 60000).toISOString(), payload_type: 4, route_type: 1, observer_id: 'x' });
  }
  return { packets, total: n };
}
// One comparison = two requests (A and B), answered together.
async function answerPair(pk, i, onlyA) {
  const a = await pk.nth(i), b = await pk.nth(i + 1);
  await a.answer(packetsBody('a' + onlyA + '-', onlyA));
  await b.answer(packetsBody('b' + onlyA + '-', 0));
}
const refEdit = (tag) => (json) => { json.reference = Object.assign({}, json.reference, { name: tag }); return json; };

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2112 a late answer never replaces a later selection, against ${BASE} ===\n`);

  // Three observers the pickers offer.
  const obsResp = await (await fetch(BASE + '/api/observers')).json();
  const OBS = (obsResp.observers || []).map((o) => o.id);
  assert(OBS.length >= 3, 'the fixture needs 3 observers, has ' + OBS.length);
  const [X, Y, Z] = OBS;

  async function newPage(vp, opts) {
    const ctx = await browser.newContext(vp.opts);
    await ctx.addInitScript(() => {
      window.addEventListener('theme-refresh', () => {
        const c = window._customizerV2;
        if (c && c.initDone) window.__bootRefreshed2112 = true;
      });
    });
    const page = await ctx.newPage();
    if (opts && opts.clock) await page.clock.install();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, errors };
  }

  try {
    for (const vp of VIEWPORTS) {
      const T = vp.touch;

      // ── Scopes ──
      await step(`${vp.name} S1: Scopes 7d, then 24h — 7d's late stats answer is not drawn`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        const s7 = await stats.nth(0);
        assert(s7.url.searchParams.get('window') === '7d', 'first load asks for 7d: ' + s7.url.search);
        await bootRefreshed(page);
        await press(page, winBtn('24h'), T);
        await answerScopes(stats, hop, 1, 0, '24h');
        await waitText(page, HOP, MARK['24h'] + ' samples');
        const w = await watch(page, `${CARDS}, ${HOP}`, [String(MARK['7d']), 'Failed']);
        await s7.pass(statsEdit('7d'));
        await s7.done;
        const h7 = await hop.maybe(1); // only an old load that goes on asks
        if (h7) await h7.answer(hopBody('7d'));
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'Scopes showed ' + seen.join(', ') + ' under 24h');
        assert((await textOf(page, CARDS)).indexOf(String(MARK['24h'])) >= 0, "24h's cards stay drawn");
        assert(!(await spinnerShown(page)), 'the spinner is off');
        assert(await page.locator(winBtn('24h') + '.active').count() === 1, 'the 24h button stays active');
        assert(!/swin=7d/.test(await page.evaluate(() => location.hash)), 'the URL does not say 7d');
        assert(stats.reqs.length === 2 && !h7, 'one request per choice: stats ' + stats.reqs.length + ', hop-depth ' + hop.reqs.length);
        // The old load did not store its window: Hop Depth shows 24h's
        // loaded stats without asking again.
        await press(page, '#scopesSubtabs [data-subtab="hopdepth"]', T);
        await settle(page);
        assert(stats.reqs.length === 2, 'the Hop Depth sub-tab asks again: ' + stats.reqs.map((r) => r.url.search).join(' '));
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} S2: Scopes — 7d's late Flood-containment answer is not drawn under 24h`, async () => {
        const { ctx, page } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        await bootRefreshed(page);
        await (await stats.nth(0)).pass(statsEdit('7d'));
        const h7 = await hop.nth(0);
        assert(h7.url.searchParams.get('window') === '7d', 'hop-depth asks for 7d: ' + h7.url.search);
        await press(page, winBtn('24h'), T);
        await answerScopes(stats, hop, 1, 1, '24h');
        await waitText(page, HOP, MARK['24h'] + ' samples');
        const w = await watch(page, `${CARDS}, ${HOP}`, [String(MARK['7d'])]);
        await h7.answer(hopBody('7d'));
        await h7.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "7d's Flood-containment table was drawn under 24h");
        assert((await textOf(page, HOP)).indexOf(MARK['24h'] + ' samples') >= 0, "24h's table stays drawn");
        assert(stats.reqs.length === 2 && hop.reqs.length === 2, 'one request per choice: ' + stats.reqs.length + ', ' + hop.reqs.length);
        // 7d stopped inside its draw and did not store its window: Hop Depth
        // shows 24h's loaded stats without loading them again (a load would
        // come from api()'s cache, so it is seen as a redraw of the cards).
        await page.evaluate((sel) => {
          window.__redraws2112 = 0;
          new MutationObserver(() => { window.__redraws2112++; }).observe(document.querySelector(sel), { childList: true });
        }, CARDS);
        await press(page, '#scopesSubtabs [data-subtab="hopdepth"]', T);
        await settle(page);
        assert(stats.reqs.length === 2, 'the Hop Depth sub-tab asks again: ' + stats.reqs.map((r) => r.url.search).join(' '));
        assert(await page.evaluate(() => window.__redraws2112) === 0, 'the Hop Depth sub-tab loaded 24h again: 7d stored its window');
        await ctx.close();
      });

      await step(`${vp.name} S3: Scopes 7d failing after 24h is drawn — no error line`, async () => {
        const { ctx, page } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        const s7 = await stats.nth(0);
        await bootRefreshed(page);
        await press(page, winBtn('24h'), T);
        await answerScopes(stats, hop, 1, 0, '24h');
        await waitText(page, HOP, MARK['24h'] + ' samples');
        const w = await watch(page, CARDS, ['Failed to load scope stats', 'scope statistics could not be loaded']); // #2038 words
        await s7.fail(500);
        await s7.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the old failure drew an error line over 24h');
        assert((await textOf(page, CARDS)).indexOf(String(MARK['24h'])) >= 0, "24h's cards stay drawn");
        await ctx.close();
      });

      await step(`${vp.name} S4: Scopes 24h -> 7d -> 24h — 7d answers first, is not drawn and leaves the spinner on`, async () => {
        const { ctx, page } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=24h`, { timeout: COLD_MS });
        const s24 = await stats.nth(0);
        await bootRefreshed(page);
        await press(page, winBtn('7d'), T);
        const s7 = await stats.nth(1);
        assert(s7.url.searchParams.get('window') === '7d', 'the button asks for 7d: ' + s7.url.search);
        await press(page, winBtn('24h'), T);
        await page.waitForFunction(() => !/swin=7d/.test(location.hash)); // 24h is the default: no swin
        await settle(page);
        assert(stats.reqs.length === 2, 'the second 24h joins the first request: ' + stats.reqs.map((r) => r.url.search).join(' '));
        const w = await watch(page, `${CARDS}, ${HOP}`, [String(MARK['7d'])]);
        await s7.pass(statsEdit('7d'));
        await s7.done;
        const h7 = await hop.maybe(0);
        if (h7 && h7.url.searchParams.get('window') === '7d') await h7.answer(hopBody('7d'));
        await settle(page);
        assert(await spinnerShown(page), "7d's answer stopped the spinner while 24h is still loading");
        await s24.pass(statsEdit('24h'));
        const h24 = await hop.nth(h7 && h7.url.searchParams.get('window') === '7d' ? 1 : 0);
        assert(h24.url.searchParams.get('window') === '24h', 'hop-depth asks for 24h: ' + h24.url.search);
        await h24.answer(hopBody('24h'));
        await waitText(page, HOP, MARK['24h'] + ' samples');
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "7d's answer was drawn under 24h");
        assert(!(await spinnerShown(page)), "24h's answer stops the spinner");
        await ctx.close();
      });

      await step(`${vp.name} S5: Scopes — leaving for Packets and coming back by a link to 24h while 7d is in flight`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        const s7 = await stats.nth(0);
        await bootRefreshed(page);
        await page.evaluate(() => { location.hash = '#/packets'; });
        await page.waitForFunction(() => !document.getElementById('scopes-cards'));
        await page.evaluate(() => { location.hash = '#/analytics?tab=scopes&swin=24h'; });
        await answerScopes(stats, hop, 1, 0, '24h');
        await waitText(page, HOP, MARK['24h'] + ' samples');
        const w = await watch(page, `${CARDS}, ${HOP}`, [String(MARK['7d'])]);
        await s7.pass(statsEdit('7d'));
        await s7.done;
        const h7 = await hop.maybe(1);
        if (h7) await h7.answer(hopBody('7d'));
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "the left page's 7d answer was drawn into the new 24h view");
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} S6: Scopes — the 60 s refresh still in flight when 7d is picked is not drawn`, async () => {
        const { ctx, page } = await newPage(vp, { clock: true });
        const stats = await hold(page, isStats), hop = await hold(page, isHop);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=24h`, { timeout: COLD_MS });
        await bootRefreshed(page);
        await answerScopes(stats, hop, 0, 0, '24h');
        await waitText(page, HOP, MARK['24h'] + ' samples');
        await page.clock.fastForward(61000); // the 60 s refresh
        const refresh = await stats.nth(1);
        assert(refresh.url.searchParams.get('window') === '24h', 'the refresh asks for 24h: ' + refresh.url.search);
        await press(page, winBtn('7d'), T);
        await answerScopes(stats, hop, 2, 1, '7d');
        await waitText(page, HOP, MARK['7d'] + ' samples');
        const w = await watch(page, `${CARDS}, ${HOP}`, [String(MARK['24h'])]);
        await refresh.pass(statsEdit('24h'));
        await refresh.done;
        const h = await hop.maybe(2);
        if (h) await h.answer(hopBody('24h'));
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "the refresh's 24h answer was drawn under 7d");
        assert((await textOf(page, CARDS)).indexOf(String(MARK['7d'])) >= 0, "7d's cards stay drawn");
        await ctx.close();
      });

      await step(`${vp.name} S7: Scopes — 24h picked while 7d waits on the area names: 7d's cards are not drawn`, async () => {
        const { ctx, page } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop), areas = await hold(page, isAreas);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        const s7 = await stats.nth(0);
        await bootRefreshed(page);
        await settle(page);
        const boot = areas.reqs.length; // the area filter's own fetch
        for (const r of areas.reqs) await r.pass();
        await s7.pass(statsEdit('7d'));
        const a7 = await areas.nth(boot); // Scopes' area names, held
        await press(page, winBtn('24h'), T);
        // 24h's stats answer; since PR#2119 review, 24h waits for the same
        // area names before it draws (S9).
        const s24 = await stats.nth(1);
        assert(s24.url.searchParams.get('window') === '24h', 'stats request #2 is for 24h: ' + s24.url.search);
        await s24.pass(statsEdit('24h'));
        await s24.done; await settle(page);
        const w = await watch(page, SCOPES_ALL, [String(MARK['7d'])]);
        await a7.answer([]);
        await a7.done;
        const h24 = await hop.nth(0);
        assert(h24.url.searchParams.get('window') === '24h', 'the only hop-depth request is 24h\'s: ' + h24.url.search);
        await h24.answer(hopBody('24h'));
        await waitText(page, HOP, MARK['24h'] + ' samples');
        const h7 = await hop.maybe(1);
        if (h7) await h7.answer(hopBody('7d'));
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "7d's answer was drawn under 24h after the area names came");
        assert(!h7, 'the old load asks for nothing more');
        await ctx.close();
      });

      await step(`${vp.name} S8: Scopes — 24h picked while 7d waits on the node list: 7d's highlights are not drawn`, async () => {
        const { ctx, page } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop), list = await hold(page, isNodePage);
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        const s7 = await stats.nth(0);
        await bootRefreshed(page);
        await settle(page);
        const boot = list.reqs.length;
        for (const r of list.reqs) await r.pass();
        await s7.pass(statsEdit('7d'));
        const n7 = await list.nth(boot); // Scopes' node list, held
        await waitText(page, CARDS, String(MARK['7d']));
        await press(page, winBtn('24h'), T);
        const s24 = await stats.nth(1);
        assert(s24.url.searchParams.get('window') === '24h', 'the button asks for 24h');
        const w = await watch(page, SCOPES_ALL, [MARK['7d'] + ' / ']);
        await s24.pass(statsEdit('24h'));
        await settle(page);
        assert(list.reqs.length === boot + 1, "24h's node list joins 7d's request: " + list.reqs.length);
        await n7.pass();
        const h = await hop.nth(0);
        if (h.url.searchParams.get('window') === '7d') { await h.answer(hopBody('7d')); await (await hop.nth(1)).answer(hopBody('24h')); }
        else await h.answer(hopBody('24h'));
        await waitText(page, HOP, MARK['24h'] + ' samples');
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "7d's highlights were drawn under 24h");
        assert((await textOf(page, HIGH)).indexOf(MARK['24h'] + ' / ') >= 0, "24h's highlights are drawn");
        assert(hop.reqs.length === 1, 'the old load asks for no hop depth: ' + hop.reqs.map((r) => r.url.search).join(' '));
        await ctx.close();
      });

      // ── Live ──
      await step(`${vp.name} S9: Scopes — 24h picked while 7d waits on the area names: 24h draws the region codes with their names`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop), areas = await hold(page, isAreas);
        const withRegions = (w) => (json) => {
          statsEdit(w)(json);
          json.configuredRegions = 2; json.usedRegions = ['#fyn']; json.unusedRegions = ['#sj'];
          return json;
        };
        const AREAS = [{ key: 'fyn', label: 'Funen2119', regionScopes: ['fyn'] }];
        await page.goto(`${BASE}/#/analytics?tab=scopes&swin=7d`, { timeout: COLD_MS });
        const s7 = await stats.nth(0);
        await bootRefreshed(page);
        await settle(page);
        const boot = areas.reqs.length; // the area filter's own fetch
        for (const r of areas.reqs) await r.pass();
        await s7.pass(withRegions('7d'));
        const a7 = await areas.nth(boot); // Scopes' area names, held
        await press(page, winBtn('24h'), T);
        const s24 = await stats.nth(1);
        assert(s24.url.searchParams.get('window') === '24h', 'the button asks for 24h: ' + s24.url.search);
        await s24.pass(withRegions('24h'));
        await s24.done; await settle(page);
        const w = await watch(page, SCOPES_ALL, [String(MARK['7d'])]);
        // A 24h load that does not wait for the area names (the bug) asks
        // for its hop-depth now and finishes drawing before they come.
        let h24 = await hop.maybe(0, 2000);
        if (h24) {
          await h24.answer(hopBody('24h'));
          await waitText(page, HOP, MARK['24h'] + ' samples');
        }
        await a7.answer(AREAS);
        await a7.done;
        if (!h24) {
          h24 = await hop.nth(0);
          await h24.answer(hopBody('24h'));
        }
        assert(h24.url.searchParams.get('window') === '24h', 'the hop-depth request is 24h\'s: ' + h24.url.search);
        await waitText(page, HOP, MARK['24h'] + ' samples');
        await settle(page);
        assert((await textOf(page, '#scopes-utilization')).indexOf('Funen2119') >= 0,
          'the region codes are drawn without their area names: ' + (await textOf(page, '#scopes-utilization')).replace(/\s+/g, ' ').slice(0, 120));
        await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "7d's answer was drawn under 24h");
        assert(areas.reqs.length === boot + 1, 'one area-names request for Scopes: ' + (areas.reqs.length - boot));
        assert(hop.reqs.length === 1, 'no hop-depth request for 7d: ' + hop.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} S10: Scopes — the area names fail, then 1h: the next load asks for them again and draws them`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const stats = await hold(page, isStats), hop = await hold(page, isHop), areas = await hold(page, isAreas);
        const withRegions = (w) => (json) => {
          statsEdit(w)(json);
          json.configuredRegions = 2; json.usedRegions = ['#fyn']; json.unusedRegions = ['#sj'];
          return json;
        };
        const AREAS = [{ key: 'fyn', label: 'Funen2119', regionScopes: ['fyn'] }];
        await page.goto(`${BASE}/#/analytics?tab=scopes`, { timeout: COLD_MS });
        const s24 = await stats.nth(0);
        await bootRefreshed(page);
        await settle(page);
        const boot = areas.reqs.length; // the area filter's own fetch
        for (const r of areas.reqs) await r.pass();
        assert(s24.url.searchParams.get('window') === '24h', 'the first load is 24h: ' + s24.url.search);
        await s24.pass(withRegions('24h'));
        const a1 = await areas.nth(boot); // Scopes' area names
        await a1.fail(500);
        await a1.done;
        await (await hop.nth(0)).answer(hopBody('24h'));
        await waitText(page, HOP, MARK['24h'] + ' samples');
        await settle(page);
        assert((await textOf(page, '#scopes-utilization')).indexOf('Funen2119') < 0, 'no area names after the failure');
        await press(page, winBtn('1h'), T);
        const s1 = await stats.nth(1);
        assert(s1.url.searchParams.get('window') === '1h', 'the button asks for 1h: ' + s1.url.search);
        await s1.pass(withRegions('1h'));
        const a2 = await areas.maybe(boot + 1, 3000);
        assert(a2, 'the next load did not ask for the area names again (' + (areas.reqs.length - boot) + ' request for Scopes)');
        await a2.answer(AREAS);
        await (await hop.nth(1)).answer(hopBody('1h'));
        await waitText(page, HOP, MARK['1h'] + ' samples');
        await settle(page);
        assert((await textOf(page, '#scopes-utilization')).indexOf('Funen2119') >= 0,
          'the region codes are drawn without their area names: ' + (await textOf(page, '#scopes-utilization')).replace(/\s+/g, ' ').slice(0, 120));
        assert(areas.reqs.length === boot + 2, 'two area-names requests for Scopes: ' + (areas.reqs.length - boot));
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} L1: Live node A, then node B — A's late "Paths Through" is not drawn in B's panel`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const paths = await hold(page, isPaths);
        await page.goto(`${BASE}/#/live`, { timeout: COLD_MS });
        await bootRefreshed(page);
        const a = await pressMarker(page, T);
        const pA = await paths.nth(0);
        await waitText(page, PANEL, 'Loading paths');
        await readyForNextMarker(page, T);
        await pressMarker(page, T, a);
        const pB = await paths.nth(1);
        assert(keyOf(pA.url) !== keyOf(pB.url), 'two different nodes: ' + keyOf(pA.url));
        await pB.answer(pathsBody('BTag', MARK['24h']));
        await waitText(page, PANEL, 'Paths Through (' + MARK['24h'] + ')');
        const w = await watch(page, PANEL, ['ATag', '(' + MARK['7d'] + ')']);
        await pA.answer(pathsBody('ATag', MARK['7d']));
        await pA.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "A's paths were drawn in B's panel: " + seen.join(', '));
        assert((await textOf(page, PANEL)).indexOf('BTagHop') >= 0, "B's paths stay drawn");
        assert(paths.reqs.length === 2, 'one request per node: ' + paths.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} L2: Live — A's late failures (paths, then the node itself) do not touch B's panel`, async () => {
        const { ctx, page } = await newPage(vp);
        const paths = await hold(page, isPaths);
        await page.goto(`${BASE}/#/live`, { timeout: COLD_MS });
        await bootRefreshed(page);
        const a = await pressMarker(page, T);
        const pA = await paths.nth(0);
        await readyForNextMarker(page, T);
        await pressMarker(page, T, a);
        await (await paths.nth(1)).answer(pathsBody('BTag', MARK['24h']));
        await waitText(page, PANEL, 'BTagHop');
        await pA.fail(500);
        await pA.done; await settle(page);
        assert((await textOf(page, PANEL)).indexOf('BTagHop') >= 0, "A's failed paths request emptied B's paths");
        await ctx.close();

        // The node request itself failing late.
        const p2 = await newPage(vp);
        const one = await hold(p2.page, isNodeOne);
        await p2.page.goto(`${BASE}/#/live`, { timeout: COLD_MS });
        await bootRefreshed(p2.page);
        const a2 = await pressMarker(p2.page, T);
        const nA = await one.nth(0);
        await readyForNextMarker(p2.page, T);
        await pressMarker(p2.page, T, a2);
        const nB = await one.nth(1);
        assert(keyOf(nA.url) !== keyOf(nB.url), 'two different nodes');
        await nB.pass();
        await p2.page.waitForFunction((sel) => { const c = document.querySelector(sel); return c && c.querySelector('h3'); }, PANEL);
        const w = await watch(p2.page, PANEL, ['Error']);
        await nA.fail(500);
        await nA.done; await settle(p2.page);
        const seen = await w.stop();
        assert(seen.length === 0, "A's failure drew an error over B's panel");
        await p2.ctx.close();
      });

      await step(`${vp.name} L3: Live A -> B -> A — B's late paths are not drawn in A's panel, and no extra request`, async () => {
        const { ctx, page } = await newPage(vp);
        const paths = await hold(page, isPaths);
        await page.goto(`${BASE}/#/live`, { timeout: COLD_MS });
        await bootRefreshed(page);
        const a = await pressMarker(page, T);
        const pA = await paths.nth(0);
        await readyForNextMarker(page, T);
        const b = await pressMarker(page, T, a);
        const pB = await paths.nth(1);
        await readyForNextMarker(page, T);
        // A again: its marker is pressed where it was.
        const again = await hittableMarkers(page);
        assert(again.some((p) => Math.hypot(p.x - a.x, p.y - a.y) < 2), "A's marker can be pressed again");
        await pressAt(page, a, T);
        await page.waitForFunction((sel) => { const c = document.querySelector(sel); return c && /Loading paths/.test(c.textContent); }, PANEL);
        await settle(page);
        assert(paths.reqs.length === 2, "A's paths again join the first request: " + paths.reqs.map((r) => keyOf(r.url).slice(0, 8)).join(' '));
        const w = await watch(page, PANEL, ['BTag']);
        await pB.answer(pathsBody('BTag', MARK['24h']));
        await pB.done; await settle(page);
        await pA.answer(pathsBody('ATag', MARK['7d']));
        await waitText(page, PANEL, 'ATagHop');
        const seen = await w.stop();
        assert(seen.length === 0, "B's paths were drawn in A's panel");
        assert(b, 'B was pressed');
        await ctx.close();
      });

      await step(`${vp.name} L4: Live — the panel closed while A's paths are in flight: nothing is drawn into it`, async () => {
        const { ctx, page } = await newPage(vp);
        const paths = await hold(page, isPaths);
        await page.goto(`${BASE}/#/live`, { timeout: COLD_MS });
        await bootRefreshed(page);
        await pressMarker(page, T);
        const pA = await paths.nth(0);
        await waitText(page, PANEL, 'Loading paths');
        await press(page, '#nodeDetailClose', T);
        await page.waitForFunction(() => document.getElementById('liveNodeDetail').classList.contains('hidden'));
        const w = await watch(page, PANEL, ['ATag']);
        await pA.answer(pathsBody('ATag', MARK['7d']));
        await pA.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "A's paths were drawn into the closed panel");
        await ctx.close();
      });

      await step(`${vp.name} L5: Live — leaving for Packets and back, then node B: A's late paths are not drawn`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const paths = await hold(page, isPaths);
        await page.goto(`${BASE}/#/live`, { timeout: COLD_MS });
        await bootRefreshed(page);
        const a = await pressMarker(page, T);
        const pA = await paths.nth(0);
        await page.evaluate(() => { location.hash = '#/packets'; });
        await page.waitForFunction(() => !document.getElementById('liveMap'));
        await page.evaluate(() => { location.hash = '#/live'; });
        await pressMarker(page, T, a);
        const pB = await paths.nth(1);
        assert(keyOf(pA.url) !== keyOf(pB.url), 'two different nodes');
        await pB.answer(pathsBody('BTag', MARK['24h']));
        await waitText(page, PANEL, 'BTagHop');
        const w = await watch(page, PANEL, ['ATag']);
        await pA.answer(pathsBody('ATag', MARK['7d']));
        await pA.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "the left page's paths were drawn in B's panel");
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      // ── Compare, two observers ──
      await step(`${vp.name} C1: Compare — A changed while the first comparison is in flight: the old one is not drawn`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const pk = await hold(page, isPackets);
        await page.goto(`${BASE}/#/compare?a=${encodeURIComponent(X)}&b=${encodeURIComponent(Y)}`, { timeout: COLD_MS });
        await pk.nth(1);
        await bootRefreshed(page);
        await choose(page, '#compareObsA', Z);
        const nA = await pk.nth(2);
        assert(nA.url.searchParams.get('observer') === Z || (await pk.nth(3)).url.searchParams.get('observer') === Z, 'the new comparison asks for Z');
        await answerPair(pk, 2, 4);
        await waitText(page, CONTENT, '4 only here');
        const w = await watch(page, CONTENT, ['17 only here', 'Error']);
        await answerPair(pk, 0, 17);
        await pk.reqs[1].done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the old comparison was drawn under the new names: ' + seen.join(', '));
        assert((await textOf(page, CONTENT)).indexOf('4 only here') >= 0, 'the new comparison stays drawn');
        assert(pk.reqs.length === 4, 'two requests per comparison: ' + pk.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} C2: Compare — the first comparison failing after the new one is drawn: no error`, async () => {
        const { ctx, page } = await newPage(vp);
        const pk = await hold(page, isPackets);
        await page.goto(`${BASE}/#/compare?a=${encodeURIComponent(X)}&b=${encodeURIComponent(Y)}`, { timeout: COLD_MS });
        await pk.nth(1);
        await bootRefreshed(page);
        await choose(page, '#compareObsA', Z);
        await pk.nth(3);
        await answerPair(pk, 2, 4);
        await waitText(page, CONTENT, '4 only here');
        // #2038: a failure is a Retry notice in its own words; 'Error' stays
        // for a raw error line.
        const w = await watch(page, CONTENT, ['Error', 'could not be compared']);
        await pk.reqs[0].fail(500);
        await pk.reqs[1].answer(packetsBody('b', 0));
        await pk.reqs[1].done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the old failure drew an error over the new comparison: ' + seen.join(', '));
        assert((await textOf(page, CONTENT)).indexOf('4 only here') >= 0, 'the new comparison stays drawn');
        await ctx.close();
      });

      await step(`${vp.name} C3: Compare A -> Z -> A — Z's late comparison is not drawn`, async () => {
        const { ctx, page } = await newPage(vp);
        const pk = await hold(page, isPackets);
        await page.goto(`${BASE}/#/compare?a=${encodeURIComponent(X)}&b=${encodeURIComponent(Y)}`, { timeout: COLD_MS });
        await pk.nth(1);
        await bootRefreshed(page);
        await choose(page, '#compareObsA', Z);
        await pk.nth(3);
        await choose(page, '#compareObsA', X);
        await pk.nth(5);
        await answerPair(pk, 4, 4);
        await waitText(page, CONTENT, '4 only here');
        const w = await watch(page, CONTENT, ['17 only here', '9 only here']);
        await answerPair(pk, 2, 17);
        await answerPair(pk, 0, 9);
        await pk.reqs[1].done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'an older comparison was drawn: ' + seen.join(', '));
        assert(pk.reqs.length === 6, 'two requests per choice: ' + pk.reqs.length);
        await ctx.close();
      });

      await step(`${vp.name} C4: Compare — the mode toggle while a comparison is in flight: it is not drawn over the reference view`, async () => {
        const { ctx, page } = await newPage(vp);
        const pk = await hold(page, isPackets);
        const ref = await hold(page, isRef);
        await page.goto(`${BASE}/#/compare?a=${encodeURIComponent(X)}&b=${encodeURIComponent(Y)}`, { timeout: COLD_MS });
        await pk.nth(1);
        await bootRefreshed(page);
        await press(page, '[data-mode-btn="ref"]', T);
        await page.waitForSelector('#compareRefObs');
        const w = await watch(page, CONTENT, ['17 only here', 'Error']);
        await answerPair(pk, 0, 17);
        await pk.reqs[1].done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the pair comparison was drawn over the reference view');
        assert(ref.reqs.length <= 1, 'no extra reference request: ' + ref.reqs.length);
        await ctx.close();
      });

      await step(`${vp.name} C9: Compare — leaving for Observers and coming back to an empty page: the old comparison is not drawn`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const pk = await hold(page, isPackets);
        await page.goto(`${BASE}/#/compare?a=${encodeURIComponent(X)}&b=${encodeURIComponent(Y)}`, { timeout: COLD_MS });
        await pk.nth(1);
        await bootRefreshed(page);
        await page.evaluate(() => { location.hash = '#/observers'; });
        await page.waitForFunction(() => !document.getElementById('compareContent'));
        await page.evaluate(() => { location.hash = '#/compare'; });
        await page.waitForSelector('#compareObsA');
        const w = await watch(page, CONTENT, ['17 only here', 'Error']);
        await answerPair(pk, 0, 17);
        await pk.reqs[1].done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "the left page's comparison was drawn into the new one: " + seen.join(', '));
        assert(pk.reqs.length === 2, 'no request without a pair: ' + pk.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      // ── Compare, one reference ──
      await step(`${vp.name} C5: Compare reference X, then Y — X answers first: not drawn, the spinner stays on`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const ref = await hold(page, isRef);
        await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(X)}`, { timeout: COLD_MS });
        const rX = await ref.nth(0);
        assert(rX.url.searchParams.get('ref') === X, 'first request is for X');
        await bootRefreshed(page);
        await choose(page, '#compareRefObs', Y);
        const rY = await ref.nth(1);
        assert(rY.url.searchParams.get('ref') === Y, 'the picker asks for Y: ' + rY.url.search);
        const w = await watch(page, CONTENT, ['RefTagX']);
        await rX.pass(refEdit('RefTagX'));
        await rX.done; await settle(page);
        assert((await textOf(page, CONTENT)).indexOf('Comparing observers') >= 0, "X's answer stopped the spinner while Y is loading");
        await rY.pass(refEdit('RefTagY'));
        await waitText(page, CONTENT, 'RefTagY');
        const seen = await w.stop();
        assert(seen.length === 0, "X's answer was drawn under Y");
        assert(ref.reqs.length === 2, 'one request per choice: ' + ref.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} C6: Compare reference — the window changed: the old answer, then the old failure, are not drawn`, async () => {
        for (const how of ['answer', 'fail']) {
          const { ctx, page } = await newPage(vp);
          const ref = await hold(page, isRef);
          await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(X)}`, { timeout: COLD_MS });
          const r24 = await ref.nth(0);
          assert(r24.url.searchParams.get('hours') === '24', 'first request is for 24 h: ' + r24.url.search);
          await bootRefreshed(page);
          await choose(page, '#compareRefHours', '6');
          const r6 = await ref.nth(1);
          assert(r6.url.searchParams.get('hours') === '6', 'the picker asks for 6 h: ' + r6.url.search);
          await r6.pass(refEdit('RefTag6'));
          await waitText(page, CONTENT, 'RefTag6');
          const w = await watch(page, CONTENT, ['RefTag24', 'Error', 'comparison could not be loaded']); // #2038 words
          if (how === 'answer') await r24.pass(refEdit('RefTag24')); else await r24.fail(500);
          await r24.done; await settle(page);
          const seen = await w.stop();
          assert(seen.length === 0, "24 h's late " + how + ' was drawn under 6 h: ' + seen.join(', '));
          assert((await textOf(page, CONTENT)).indexOf('RefTag6') >= 0, "6 h's answer stays drawn (" + how + ')');
          await ctx.close();
        }
      });

      await step(`${vp.name} C7: Compare reference cleared while a request is in flight — it is not drawn`, async () => {
        const { ctx, page } = await newPage(vp);
        const ref = await hold(page, isRef);
        await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(X)}`, { timeout: COLD_MS });
        const rX = await ref.nth(0);
        await bootRefreshed(page);
        await choose(page, '#compareRefObs', '');
        await waitText(page, CONTENT, 'Select a reference observer');
        const w = await watch(page, CONTENT, ['RefTagX']);
        await rX.pass(refEdit('RefTagX'));
        await rX.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "X's answer was drawn after the reference was cleared");
        assert((await textOf(page, CONTENT)).indexOf('Select a reference observer') >= 0, 'the prompt stays');
        assert(ref.reqs.length === 1, 'no request for no reference: ' + ref.reqs.length);
        // Nor is it kept: the next reference shows the spinner, not X's answer.
        const w2 = await watch(page, CONTENT, ['RefTagX']);
        await choose(page, '#compareRefObs', Y);
        const rY = await ref.nth(1);
        assert(rY.url.searchParams.get('ref') === Y, 'the picker asks for Y');
        await settle(page);
        const seen2 = await w2.stop();
        assert(seen2.length === 0, "X's answer, kept after the clear, was shown while Y loads");
        assert((await textOf(page, CONTENT)).indexOf('Comparing observers') >= 0, 'the spinner shows while Y loads');
        await ctx.close();
      });

      await step(`${vp.name} C8: Compare reference X -> Y -> X — Y's late answer is not drawn, and no extra request`, async () => {
        const { ctx, page } = await newPage(vp);
        const ref = await hold(page, isRef);
        await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(X)}`, { timeout: COLD_MS });
        const rX = await ref.nth(0);
        await bootRefreshed(page);
        await choose(page, '#compareRefObs', Y);
        const rY = await ref.nth(1);
        await choose(page, '#compareRefObs', X);
        await settle(page);
        assert(ref.reqs.length === 2, 'X again joins the first request: ' + ref.reqs.map((r) => r.url.searchParams.get('ref').slice(0, 8)).join(' '));
        await rX.pass(refEdit('RefTagX'));
        await waitText(page, CONTENT, 'RefTagX');
        const w = await watch(page, CONTENT, ['RefTagY']);
        await rY.pass(refEdit('RefTagY'));
        await rY.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, "Y's late answer was drawn under X");
        await ctx.close();
      });

      await step(`${vp.name} C10: Compare reference — the only observer picked while a stale link's request is in flight: its "no other observers" line shows`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const solo = obsResp.observers.find((o) => o.id === X);
        await page.route((url) => url.pathname === '/api/observers', (r) => r.fulfill({ json: Object.assign({}, obsResp, { observers: [solo] }) }));
        const ref = await hold(page, isRef);
        // A shared link names Y, which this instance no longer lists.
        await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(Y)}`, { timeout: COLD_MS });
        const rY = await ref.nth(0);
        assert(rY.url.searchParams.get('ref') === Y, 'the link asks for Y');
        await bootRefreshed(page);
        await choose(page, '#compareRefObs', X);
        await waitText(page, CONTENT, 'No other observers are available');
        const w = await watch(page, CONTENT, ['RefTagY', 'Comparing observers']);
        await rY.pass(refEdit('RefTagY'));
        await rY.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the panel showed ' + seen.join(', ') + ' after X was picked');
        assert((await textOf(page, CONTENT)).indexOf('No other observers are available') >= 0, 'the line stays');
        assert(ref.reqs.length === 1, 'nothing to ask for X: ' + ref.reqs.length);
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await ctx.close();
      });

      await step(`${vp.name} C11: Compare — the mode toggle to two observers while a reference request is in flight: its spinner does not stay`, async () => {
        const { ctx, page, errors } = await newPage(vp);
        const ref = await hold(page, isRef);
        const pk = await hold(page, isPackets);
        await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(X)}`, { timeout: COLD_MS });
        const rX = await ref.nth(0);
        await bootRefreshed(page);
        await waitText(page, CONTENT, 'Comparing observers');
        await press(page, '[data-mode-btn="pair"]', T);
        await page.waitForSelector('#compareObsA');
        const w = await watch(page, CONTENT, ['RefTagX', 'Comparing observers']);
        await rX.pass(refEdit('RefTagX'));
        await rX.done; await settle(page);
        const seen = await w.stop();
        assert(seen.length === 0, 'the two-observer view showed ' + seen.join(', '));
        assert((await textOf(page, CONTENT)).trim() === '', 'empty until two observers are picked: ' + (await textOf(page, CONTENT)).slice(0, 60));
        assert(pk.reqs.length === 0, 'no comparison without a pair: ' + pk.reqs.length);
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
