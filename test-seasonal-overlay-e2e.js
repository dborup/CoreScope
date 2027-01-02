/**
 * E2E: Live seasonal overlay, Santa and snow (live-seasonal.js).
 *
 * The server's live.seasonal block is replaced per context through a route
 * on /api/config/client (the fixture server has none, so it is off). The
 * app's WebSocket is replaced with page.routeWebSocket, which sends the
 * packet frames. Routes use 3-byte prefixes of fixture nodes, picked by
 * distance (map.distance), so each hop's length is known.
 *
 *   1. enabled:true at 1280x800: the sleigh toggle visible and on with
 *      Santa / sleigh labels, a controller, no overlay canvas.
 *   2. Short hops and a far pair with an unresolved hop between them fly
 *      nothing; the packets reach the effect.
 *   3. A route a -> b -> c with a long a -> b hop: one sleigh in the
 *      seasonalSanta pane (pointer-events none, under the popup pane) that
 *      follows the packet: it starts on a, stays on the route (sampled every
 *      frame), reaches b one packet leg (660 ms) later, ends on c and fades,
 *      facing its way on each leg. A second long route during the flight
 *      adds nothing; one right after it adds nothing either (10 min gap);
 *      no rAF from live-seasonal.js once it has landed (idle).
 *   4. Popups stay clickable: a Leaflet popup under a flying sleigh takes
 *      the click on its button.
 *   5. VCR: a rewind replays stubbed DB packets; they reach the effect in
 *      REPLAY mode.
 *   6. The toggle off removes a sleigh in flight and its rAF; it is saved,
 *      so a reload starts off and a long hop flies nothing.
 *   7. Leaving Live with a sleigh in flight removes it; no page error.
 *   8. The default (no live.seasonal; served as the master switch off with
 *      santa { enabled, minGapMinutes 10, minHopKm 100 } and snow off) and
 *      enabled:false: no toggle, no controller, no pane, no sleigh, no snow.
 *      The old from/to keys are ignored.
 *  8b. A configured frequency (santa.minGapMinutes 0.5, minHopKm 40): a 45-90 km
 *      hop, which the default 100 km ignores, flies; a second one right
 *      after it waits; one 30 s after the first start flies again, inside
 *      the 10 min the default would block.
 *   9. Reduced motion: the toggle shows off and disabled with the reason,
 *      nothing flies; switching the media query off and on again turns
 *      Santa on and off live.
 *  10. A 375x560 touch phone: the sleigh follows the route, no canvas.
 *
 * Snow (live.seasonal.snow):
 *  11. "activity": the Snow toggle next to Santa's, a canvas in the
 *      seasonalSnow pane, no flake and no rAF before a packet; packets
 *      bring flakes; when the packets stop the flakes fall out and the loop
 *      stops (no rAF from live-seasonal.js).
 *  12. "constant": it keeps snowing with no packets; maxFlakes holds under
 *      a burst of packets.
 *  13. The two toggles are independent, each with its own saved choice.
 *  14. The snow sits under a popup: its pane is a sibling of the popup and
 *      tooltip panes with a lower z-index, never interactive; a canvas
 *      painted with --seasonal-snow shows on the map but not inside an
 *      open popup (pixels of a screenshot).
 *  15. The master switch off with both effects on: no toggle, controller,
 *      pane, canvas or rAF.
 *  16. Santa still flies with constant snow on; the two share one rAF per
 *      frame.
 *  17. Reduced motion: both toggles off and disabled with the reason; the
 *      media query is followed live for both.
 *  18. A 375x560 touch phone: the canvas takes the map's size and snows;
 *      a window resize resizes it.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-seasonal-overlay-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { within } = require('./tests/e2e-within');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const ON = { enabled: true };
const LEG_MS = 660;

let seq = 0;
function packet(hops, extra) {
  const i = ++seq;
  const hash = ('5ea' + String(i).padStart(5, '0')).padEnd(16, 'c');
  return { type: 'packet', data: Object.assign({
    id: 5000000 + i, hash, observer_id: 'obs-seasonal', observer_name: 'E2E-seasonal', snr: 5, rssi: -90,
    raw_hex: '15000102030405060708090a0b0c0d0e0f',
    timestamp: new Date().toISOString(),
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#e2e', text: 'seasonal ' + i }, path: { hops: hops || [] } },
  }, extra || {}) };
}

// open: a context whose /api/config/client carries `seasonal` (unless
// opts.seasonal is null: the server's own block, off on the fixture).
async function open(browser, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(Object.assign({ viewport: opts.viewport || { width: 1280, height: 800 } },
    opts.touch ? { hasTouch: true, isMobile: true } : {}, opts.reducedMotion ? { reducedMotion: 'reduce' } : {}));
  const h = { ctx, sockets: [], errors: [] };
  const seasonal = opts.seasonal === undefined ? ON : opts.seasonal;
  if (seasonal) {
    await ctx.route(/\/api\/config\/client(\?|$)/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.seasonal = seasonal;
      await route.fulfill({ response: res, json: body });
    });
  }
  await ctx.routeWebSocket(/.*/, (ws) => { h.sockets.push(ws); });
  const page = await ctx.newPage();
  // Count requestAnimationFrame calls made from live-seasonal.js.
  await page.addInitScript(() => {
    window.__santaRaf = 0;
    const orig = window.requestAnimationFrame;
    window.requestAnimationFrame = function (fn) {
      if (/live-seasonal\.js/.test(new Error().stack || '')) window.__santaRaf++;
      return orig.call(window, fn);
    };
  });
  page.on('pageerror', (e) => h.errors.push(String(e.stack || e.message).split('\n').slice(0, 3).join(' | ')));
  h.page = page;
  h.send = async (frames) => {
    const ws = h.sockets[h.sockets.length - 1];
    assert(ws, 'the app socket connected');
    for (const f of [].concat(frames)) ws.send(JSON.stringify(f));
  };
  h.goto = async () => {
    await page.goto(BASE + '/?r=' + Date.now() + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler() && window._liveGetMap && window._liveGetMap(), null, { timeout: 20000 });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined, null, { timeout: 5000 });
    await page.evaluate(() => window.MeshConfigReady);
    await page.waitForTimeout(300); // initSeasonal runs after the config promise; kept fixed: the default case asserts nothing appears (#2017)
  };
  // spy records onPacket calls of the current controller: the long hop's
  // km (0 for none; onPacket gets the paths and looks for it itself) and
  // the VCR mode. live.js asks ready() once per packet group and calls
  // onPacket only when Santa could fly (#1305 N3), so every group, gap or
  // not, is in __seasonalGroups (its VCR mode).
  h.spy = () => page.evaluate(() => {
    const s = window._liveSeasonal();
    window.__seasonalCalls = [];
    window.__seasonalGroups = [];
    const ready = s.ready;
    s.ready = function () {
      window.__seasonalGroups.push({ mode: window._liveVCR().mode });
      return ready.apply(this, arguments);
    };
    const orig = s.onPacket;
    s.onPacket = function (paths) {
      const hop = window.LiveSeasonal.longestHop(paths);
      window.__seasonalCalls.push({ km: hop ? hop.km : 0, mode: window._liveVCR().mode });
      return orig.apply(this, arguments);
    };
  });
  return h;
}

// untilState waits (#2017) until the page's state() answer satisfies pred
// (the source of a function of that answer), instead of a fixed pause, but no
// longer than that pause (ms): a state that comes later still fails the
// assertion that follows, which reads and checks the state (PR#2039 review).
async function untilState(page, pred, ms) {
  await within(ms, left => page.waitForFunction(([st, pr]) => (0, eval)('(' + pr + ')')((0, eval)('(' + st + ')')()), [state.toString(), pred.toString()], { timeout: left }));
}

function state() {
  const label = document.getElementById('liveSeasonalLabel');
  const toggle = document.getElementById('liveSeasonalToggle');
  const s = window._liveSeasonal && window._liveSeasonal();
  return {
    canvas: !!document.getElementById('liveSeasonalCanvas'),
    label: !!label && getComputedStyle(label).display !== 'none',
    title: label ? label.title : '',
    checked: !!toggle && toggle.checked,
    disabled: !!toggle && toggle.disabled,
    controller: !!s, flying: s ? s.santaFlying() : false,
    santas: document.querySelectorAll('.live-santa').length,
    pane: !!(window._liveGetMap && window._liveGetMap() && window._liveGetMap().getPane('seasonalSanta')),
    snowLabel: !!document.getElementById('liveSnowLabel') && getComputedStyle(document.getElementById('liveSnowLabel')).display !== 'none',
    snow: !!(window._liveSnow && window._liveSnow()),
    snowPane: !!(window._liveGetMap && window._liveGetMap() && window._liveGetMap().getPane('seasonalSnow')),
  };
}

// pickRoute: positioned fixture nodes with unique 3-byte prefixes for a
// route a -> b (minKm..maxKm) -> c (5..60 km from b), all inside the view
// kept 80 px from its edges when `visible`; their container points. Under
// ~180 km: the client's prefix resolver drops a hop past MAX_HOP_DIST (1.8
// deg, ~200 km) as unreliable, and an unresolved hop is no link. It waits
// for the node list, which a VCR resume-live clears and reloads.
async function pickRoute(page, o) {
  await page.waitForFunction(() => Object.values(window._liveNodeData() || {}).filter((x) => x.lat && x.lon && x.public_key).length >= 20, null, { timeout: 10000 });
  const r = await page.evaluate((o) => {
    const map = window._liveGetMap();
    const size = map.getSize();
    const count = {};
    const all = Object.values(window._liveNodeData()).filter((x) => x.lat && x.lon && x.public_key);
    for (const x of all) { const p = x.public_key.slice(0, 6).toLowerCase(); count[p] = (count[p] || 0) + 1; }
    const nodes = all.filter((x) => count[x.public_key.slice(0, 6).toLowerCase()] === 1).map((x) => {
      const pt = map.latLngToContainerPoint([x.lat, x.lon]);
      return { p: x.public_key.slice(0, 6).toLowerCase(), ll: [x.lat, x.lon], x: pt.x, y: pt.y };
    });
    const inside = (n) => n.x >= 80 && n.y >= 80 && n.x <= size.x - 80 && n.y <= size.y - 80;
    const pool = o.visible ? nodes.filter(inside) : nodes;
    const km = (a, b) => map.distance(a.ll, b.ll) / 1000;
    for (const a of pool) {
      for (const b of pool) {
        const ab = km(a, b);
        if (a === b || ab < o.minKm || ab >= o.maxKm) continue;
        if (!o.third) return { km: ab, nodes: [a, b] };
        const c = pool.find((x) => x !== a && x !== b && km(b, x) >= 5 && km(b, x) < 60);
        if (c) return { km: ab, nodes: [a, b, c] };
      }
    }
    return null;
  }, Object.assign({ minKm: 110, maxKm: 180, visible: false, third: true }, o));
  assert(r, 'the fixture has a route for ' + JSON.stringify(o));
  r.hops = r.nodes.map((n) => n.p);
  return r;
}
const pickShort = (page) => pickRoute(page, { minKm: 5, maxKm: 60, third: false });

// startTrack samples the sleigh's centre (map container px) and its
// transform every frame until it has come and gone.
function startTrack(page) {
  return page.evaluate(() => {
    window.__track = { pts: [], done: false };
    const box = () => window._liveGetMap().getContainer().getBoundingClientRect();
    (function f() {
      const el = document.querySelector('.live-santa');
      if (el) {
        const r = el.getBoundingClientRect(), b = box();
        const body = document.querySelector('.live-santa-body');
        window.__track.pts.push({ t: performance.now(), x: r.left + r.width / 2 - b.left, y: r.top + r.height / 2 - b.top,
          tf: body.style.transform, op: Number(getComputedStyle(body).opacity) });
      } else if (window.__track.pts.length) { window.__track.done = true; return; }
      requestAnimationFrame(f);
    })();
  });
}
async function endTrack(page) {
  await page.waitForFunction(() => window.__track && window.__track.done, null, { timeout: 15000 });
  return page.evaluate(() => window.__track);
}
// flyRoute sends the route and waits for the one sleigh. It first waits
// for earlier packet animations to drain: Santa only takes a packet whose
// path animatePath will draw (below MAX_CONCURRENT_ANIMS).
async function flyRoute(h, route) {
  await h.page.waitForFunction(() => Number((document.getElementById('liveAnimCount') || {}).textContent || 0) < 5, null, { timeout: 10000 });
  await h.send(packet(route.hops));
  await h.page.waitForFunction(() => document.querySelectorAll('.live-santa').length === 1, null, { timeout: 5000 });
}
// toggleOffOn: a fresh controller (its 10 min gap starts over).
async function toggleOffOn(page) {
  await page.evaluate(() => { const t = document.getElementById('liveSeasonalToggle'); t.click(); t.click(); });
  await page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 3000 });
}
// distToRoute: px from p to the polyline through pts.
function distToRoute(p, pts) {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy));
  }
  return best;
}
// checkFollows: the sampled flight followed route r leg by leg.
async function checkFollows(page, tr, r) {
  const pts = r.nodes;
  const first = tr.pts[0];
  assert(Math.hypot(first.x - pts[0].x, first.y - pts[0].y) < 6, 'starts on the first node: ' + JSON.stringify({ first, a: pts[0] }));
  const worst = Math.max.apply(null, tr.pts.map((p) => distToRoute(p, pts)));
  assert(worst < 6, 'stays on the route (no edge-to-edge path): worst ' + worst.toFixed(1) + ' px');
  const end = pts[pts.length - 1], last = tr.pts[tr.pts.length - 1];
  assert(Math.hypot(last.x - end.x, last.y - end.y) < 6, 'ends on the last node: ' + JSON.stringify({ last, end }));
  // In step: it reaches node k about k packet legs after the start.
  for (let k = 1; k < pts.length; k++) {
    const hit = tr.pts.find((p) => Math.hypot(p.x - pts[k].x, p.y - pts[k].y) < 3);
    assert(hit, 'reaches node ' + k);
    const dt = hit.t - first.t;
    assert(Math.abs(dt - k * LEG_MS) < 250, 'node ' + k + ' at ' + dt.toFixed(0) + ' ms, want ~' + k * LEG_MS);
  }
  const total = last.t - first.t;
  assert(total > (pts.length - 1) * LEG_MS && total < (pts.length - 1) * LEG_MS + 1200, 'flight ' + total.toFixed(0) + ' ms');
  assert(tr.pts.some((p) => p.op < 1), 'it fades out at the end');
  // Faces its way on each leg.
  const want = await page.evaluate((pts) => pts.slice(1).map((b, i) =>
    window.LiveSeasonal.spriteTransform(Math.atan2(b.y - pts[i].y, b.x - pts[i].x) * 180 / Math.PI)), pts);
  const seen = [];
  for (const p of tr.pts) if (seen[seen.length - 1] !== p.tf) seen.push(p.tf);
  assert(JSON.stringify(seen.slice(0, want.length)) === JSON.stringify(want), 'faces each leg: ' + JSON.stringify({ seen, want }));
  return total;
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('Live seasonal overlay (Santa and snow) E2E against ' + BASE);

  const d = await open(browser, {});
  await d.goto();

  await step('enabled: the sleigh toggle on, a controller, no overlay canvas', async () => {
    await d.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 5000 });
    const s = await d.page.evaluate(state);
    assert(s.label && s.checked && !s.disabled && s.controller, 'toggle visible and on: ' + JSON.stringify(s));
    assert(!s.canvas, 'no overlay canvas: ' + JSON.stringify(s));
    const t = await d.page.evaluate(() => ({ title: document.getElementById('liveSeasonalLabel').title,
      aria: document.getElementById('liveSeasonalToggle').getAttribute('aria-label'), desc: document.getElementById('seasonalDesc').textContent }));
    assert(/santa/i.test(t.title) && /sleigh/i.test(t.aria) && /sleigh/i.test(t.desc), 'labels say Santa / sleigh: ' + JSON.stringify(t));
    assert(!/snow|❄/i.test(t.title + t.aria + t.desc), 'no snow in the labels: ' + JSON.stringify(t));
  });

  await step('short hops and an unresolved gap fly nothing; packets reach the effect', async () => {
    await d.spy();
    const short = await pickShort(d.page);
    const far = await pickRoute(d.page, { third: false });
    const batch = [];
    for (let i = 0; i < 30; i++) batch.push(packet(short.hops));
    batch.push(packet([]));
    batch.push(packet([far.hops[0], 'f0e1d2', far.hops[1]])); // the middle hop is no fixture node
    await d.send(batch);
    await d.page.waitForFunction(() => window.__seasonalCalls.length >= 32, null, { timeout: 5000 });
    await d.page.waitForTimeout(400); // kept fixed: no flight must start for short hops (#2017)
    const calls = await d.page.evaluate(() => window.__seasonalCalls);
    assert(calls.slice(0, 30).every((c) => c.km > 0 && c.km < 100), 'short hops measured: ' + JSON.stringify(calls.slice(0, 3)));
    assert(calls[30].km === 0, 'no hop at all: ' + JSON.stringify(calls[30]));
    assert(calls[31].km < 100, 'no long link across the unresolved hop: ' + JSON.stringify(calls[31]));
    const s = await d.page.evaluate(state);
    assert(s.santas === 0 && !s.flying && !s.pane, JSON.stringify(s));
    assert(await d.page.evaluate(() => window.__santaRaf) === 0, 'no rAF while nothing flies');
  });

  await step('a long hop: one sleigh follows the packet along its route, leg by leg, in step', async () => {
    const r = await pickRoute(d.page, { visible: true });
    await startTrack(d.page);
    await flyRoute(d, r);
    const last = await d.page.evaluate(() => window.__seasonalCalls.slice(-1)[0]);
    assert(last.km >= 100, 'the hop is long: ' + JSON.stringify(last));
    const pane = await d.page.evaluate(() => {
      const map = window._liveGetMap();
      const p = map.getPane('seasonalSanta'), s = document.querySelector('.live-santa');
      const z = (n) => Number(getComputedStyle(map.getPane(n)).zIndex);
      return { pe: getComputedStyle(p).pointerEvents, z: Number(getComputedStyle(p).zIndex), popZ: z('popupPane'), tipZ: z('tooltipPane'),
        santaPe: getComputedStyle(s).pointerEvents, inPane: p.contains(s), svg: !!s.querySelector('svg.live-santa-sprite') };
    });
    assert(pane.pe === 'none' && pane.santaPe === 'none', 'pointer-events: ' + JSON.stringify(pane));
    assert(pane.z < pane.tipZ && pane.z < pane.popZ, 'under the tooltip and popup panes: ' + JSON.stringify(pane));
    assert(pane.inPane && pane.svg, 'the sprite in the pane: ' + JSON.stringify(pane));
    await d.send(packet(r.hops.slice().reverse()));
    await d.page.waitForTimeout(150); // kept fixed: no second sleigh must appear (#2017)
    assert((await d.page.evaluate(state)).santas === 1, 'one sleigh at a time');
    const tr = await endTrack(d.page);
    const total = await checkFollows(d.page, tr, r);
    console.log('    ' + r.nodes.length + ' nodes, long hop ' + r.km.toFixed(0) + ' km, flight ' + total.toFixed(0) + ' ms, ' + tr.pts.length + ' frames');
    await d.page.evaluate(() => { window.__santaRaf = 0; });
    await d.send(packet(r.hops));
    await d.page.waitForTimeout(1000); // kept fixed: no second flight within the gap (#2017)
    assert((await d.page.evaluate(state)).santas === 0, 'the 10 min gap: no second flight');
    assert(await d.page.evaluate(() => window.__santaRaf) === 0, 'idle after landing: no rAF from live-seasonal.js');
  });

  await step('popups stay clickable under a flying sleigh', async () => {
    await toggleOffOn(d.page);
    const r = await pickRoute(d.page, { visible: true });
    await flyRoute(d, r);
    const p = await d.page.evaluate(() => {
      const map = window._liveGetMap();
      const s = document.querySelector('.live-santa').getBoundingClientRect(), c = map.getContainer().getBoundingClientRect();
      const btn = document.createElement('button');
      btn.id = 'seasonalPopupBtn'; btn.textContent = 'Click me';
      btn.addEventListener('click', () => { window.__popupClicked = true; });
      // The popup's tip at the sleigh: the button sits right over it.
      window.L.popup().setLatLng(map.containerPointToLatLng([s.left + s.width / 2 - c.left, s.top + s.height / 2 - c.top + 45])).setContent(btn).openOn(map);
      const b = btn.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, overlap: !(b.right < s.left || b.left > s.right || b.bottom < s.top || b.top > s.bottom) };
    });
    assert(p.overlap, 'the button lies under the sleigh');
    const hit = await d.page.evaluate((q) => { const e = document.elementFromPoint(q.x, q.y); return e && e.id; }, p);
    assert(hit === 'seasonalPopupBtn', 'hit ' + hit);
    await d.page.mouse.click(p.x, p.y);
    assert(await d.page.evaluate(() => window.__popupClicked === true), 'the popup button took the click');
    await d.page.evaluate(() => window._liveGetMap().closePopup());
  });

  await step('VCR rewind replays packets into the effect', async () => {
    await d.spy();
    const now = await d.page.evaluate(() => Date.now());
    const rows = [];
    for (let i = 0; i < 12; i++) {
      const p = packet([]).data;
      rows.push({ id: p.id, hash: p.hash, raw_hex: p.raw_hex, observer_id: 'obs-seasonal', observer_name: 'E2E-seasonal',
        timestamp: new Date(now - 60000 + i * 200).toISOString(), path_json: '[]', decoded_json: JSON.stringify({ type: 'GRP_TXT' }) });
    }
    await d.page.route(/\/api\/packets\?.*since=/, (route) => route.fulfill({ json: { packets: rows.slice().reverse(), total: rows.length } }));
    await d.page.evaluate(() => { window.__seasonalGroups.length = 0; });
    await d.page.click('#vcrRewindBtn');
    await d.page.waitForFunction(() => window.__seasonalGroups.filter((c) => c.mode === 'REPLAY').length >= 5, null, { timeout: 15000 });
    await d.page.evaluate(() => window._liveVcrResumeLive());
    await d.page.unroute(/\/api\/packets\?.*since=/);
  });

  await step('the toggle off removes a sleigh in flight and its rAF, and is saved', async () => {
    await toggleOffOn(d.page);
    const r = await pickRoute(d.page);
    await flyRoute(d, r);
    await d.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); window.__santaRaf = 0; });
    await d.page.waitForTimeout(400); // kept fixed: rAF must stay at 0 after off (#2017)
    const s = await d.page.evaluate(state);
    assert(!s.controller && s.santas === 0 && !s.checked && !s.canvas, 'all gone: ' + JSON.stringify(s));
    assert(await d.page.evaluate(() => window.__santaRaf) === 0, 'no rAF from the sleigh after off');
    await d.send(packet(r.hops));
    await d.page.waitForTimeout(400); // kept fixed: nothing must fly while off (#2017)
    assert((await d.page.evaluate(state)).santas === 0, 'a long hop flies nothing while off');
    assert(await d.page.evaluate(() => localStorage.getItem('live-seasonal-off')) === 'true', 'saved');
    await d.page.reload({ waitUntil: 'domcontentloaded' });
    await d.page.waitForFunction(() => window._liveGetMap && window._liveGetMap() && window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
    await d.page.evaluate(() => window.MeshConfigReady);
    await d.page.waitForFunction(() => getComputedStyle(document.getElementById('liveSeasonalLabel')).display !== 'none', null, { timeout: 5000 });
    const rr = await d.page.evaluate(state);
    assert(!rr.controller && !rr.checked && rr.label && !rr.disabled, 'reload starts off: ' + JSON.stringify(rr));
    await d.send(packet((await pickRoute(d.page)).hops));
    await d.page.waitForTimeout(400); // kept fixed: nothing must fly (#2017)
    assert((await d.page.evaluate(state)).santas === 0, 'no sleigh after the reload');
    await d.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); });
    await d.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 3000 });
    assert(await d.page.evaluate(() => localStorage.getItem('live-seasonal-off')) === 'false', 'on is saved too');
  });

  await step('leaving Live with a sleigh in flight removes it and the controller', async () => {
    await flyRoute(d, await pickRoute(d.page));
    await d.page.evaluate(() => { location.hash = '#/packets'; });
    await within(800, left => d.page.waitForFunction(() => !(window._liveSeasonal && window._liveSeasonal()) && !document.querySelectorAll('.live-santa').length, null, { timeout: left })); // #2017: gone within the old 800 ms; the assertion below reports it
    const s = await d.page.evaluate(() => ({ s: !!(window._liveSeasonal && window._liveSeasonal()), santa: document.querySelectorAll('.live-santa').length }));
    assert(!s.s && !s.santa, JSON.stringify(s));
    assert(d.errors.length === 0, 'page errors: ' + d.errors.join(' || '));
  });
  await d.ctx.close();

  async function longHopFliesNothing(h) {
    await h.send(packet((await pickRoute(h.page)).hops));
    await h.page.waitForTimeout(700); // kept fixed: nothing must appear (#2017)
    return h.page.evaluate(state);
  }

  await step('the default (no live.seasonal on the server): nothing at all', async () => {
    const h = await open(browser, { seasonal: null });
    await h.goto();
    const cfg = await h.page.evaluate(() => window.MC_SEASONAL_CFG);
    assert(JSON.stringify(cfg) === JSON.stringify({ enabled: false,
      santa: { enabled: true, minGapMinutes: 10, minHopKm: 100 },
      snow: { enabled: false, mode: 'activity', flakesPerPacket: 2, baseRate: 2, maxFlakes: 150 } }),
    'the server serves the master switch off with every default: ' + JSON.stringify(cfg));
    const s = await longHopFliesNothing(h);
    assert(!s.label && !s.snowLabel && !s.controller && !s.snow && !s.santas && !s.pane && !s.snowPane && !s.canvas, JSON.stringify(s));
    assert(await h.page.evaluate(() => window.__santaRaf) === 0, 'no rAF');
    await h.ctx.close();
  });

  await step('enabled:false: nothing at all', async () => {
    const h = await open(browser, { seasonal: { enabled: false } });
    await h.goto();
    const s = await longHopFliesNothing(h);
    assert(!s.label && !s.controller && !s.santas && !s.pane, JSON.stringify(s));
    await h.ctx.close();
  });

  await step('old from/to keys are ignored: enabled:true with a past window still flies', async () => {
    const h = await open(browser, { seasonal: { enabled: true, from: '01-01', to: '01-02' } });
    await h.goto();
    await h.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 5000 });
    await flyRoute(h, await pickRoute(h.page));
    await h.ctx.close();
  });

  await step('a configured short gap and low threshold: two flights 30 s apart on a sub-100 km hop', async () => {
    const h = await open(browser, { seasonal: { enabled: true, santa: { minGapMinutes: 0.5, minHopKm: 40 } } });
    await h.goto();
    await h.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 5000 });
    await h.spy();
    const r = await pickRoute(h.page, { minKm: 45, maxKm: 90 });
    await flyRoute(h, r);
    const t0 = Date.now();
    const first = await h.page.evaluate(() => window.__seasonalCalls.slice(-1)[0]);
    assert(first.km >= 40 && first.km < 100, 'a hop the default threshold ignores flew: ' + JSON.stringify(first));
    await h.page.waitForFunction(() => document.querySelectorAll('.live-santa').length === 0, null, { timeout: 10000 });
    await h.send(packet(r.hops));
    await h.page.waitForTimeout(700); // kept fixed: no second flight inside the gap (#2017)
    assert((await h.page.evaluate(state)).santas === 0, 'inside the 30 s gap: no second flight yet');
    // kept fixed: the product's 30 s gap is under test (#2017)
    await h.page.waitForTimeout(Math.max(0, 30500 - (Date.now() - t0)));
    await flyRoute(h, r);
    const dt = Date.now() - t0;
    assert(dt < 600000, 'the second flight came ' + dt + ' ms after the first');
    console.log('    hop ' + r.km.toFixed(0) + ' km, second flight ' + (dt / 1000).toFixed(1) + ' s after the first');
    assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' || '));
    await h.ctx.close();
  });

  await step('reduced motion: the toggle off and disabled with the reason; the media query is followed live', async () => {
    const h = await open(browser, { reducedMotion: true });
    await h.goto();
    let s = await longHopFliesNothing(h);
    assert(s.label && s.disabled && !s.checked && !s.controller && !s.santas, 'off and disabled: ' + JSON.stringify(s));
    assert(/reduced motion/i.test(s.title), 'says why: ' + s.title);
    assert(/reduced motion/i.test(await h.page.evaluate(() => document.getElementById('seasonalDesc').textContent)), 'for screen readers too');
    await h.page.emulateMedia({ reducedMotion: 'no-preference' });
    await h.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 3000 });
    s = await h.page.evaluate(state);
    assert(s.checked && !s.disabled && !/reduced/i.test(s.title), 'back on when the preference goes: ' + JSON.stringify(s));
    await flyRoute(h, await pickRoute(h.page));
    await h.page.emulateMedia({ reducedMotion: 'reduce' });
    await untilState(h.page, (x) => x.disabled && !x.checked && !x.controller && !x.santas, 300);
    s = await h.page.evaluate(state);
    assert(s.disabled && !s.checked && !s.controller && !s.santas, 'off again, the sleigh in flight gone: ' + JSON.stringify(s));
    assert(await h.page.evaluate(() => localStorage.getItem('live-seasonal-off')) === null, 'the saved choice is untouched');
    await h.ctx.close();
  });

  await step('375x560 phone: the sleigh follows the route, no canvas', async () => {
    const h = await open(browser, { viewport: { width: 375, height: 560 }, touch: true });
    await h.goto();
    await h.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 5000 });
    const r = await pickRoute(h.page);
    await startTrack(h.page);
    await flyRoute(h, r);
    const tr = await endTrack(h.page);
    await checkFollows(h.page, tr, r);
    assert(!(await h.page.evaluate(state)).canvas, 'no canvas');
    assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' || '));
    await h.ctx.close();
  });

  // ── Snow ───────────────────────────────────────────────────────────────
  const SNOW_ON = (snow, santa) => ({ enabled: true, santa: santa || { enabled: true }, snow: Object.assign({ enabled: true }, snow || {}) });
  const snowState = () => window._liveSnow && window._liveSnow()
    ? { count: window._liveSnow().count(), running: window._liveSnow().running(), mode: window._liveSnow().mode() } : null;
  async function waitSnow(h) {
    await h.page.waitForFunction(() => !!(window._liveSnow && window._liveSnow()), null, { timeout: 5000 });
  }
  // rafIn: rAF calls from live-seasonal.js during ms.
  async function rafIn(h, ms) {
    const a = await h.page.evaluate(() => window.__santaRaf);
    await h.page.waitForTimeout(ms); // kept fixed: a measuring window (#2017)
    return (await h.page.evaluate(() => window.__santaRaf)) - a;
  }
  // shortPackets: n packets on a short route (no long hop: Santa stays home).
  async function shortPackets(h, n) {
    const r = await pickShort(h.page);
    const frames = [];
    for (let i = 0; i < n; i++) frames.push(packet(r.hops));
    await h.send(frames);
  }

  await step('snow, activity: no flake and no rAF before packets; packets snow; it stops when they stop', async () => {
    const h = await open(browser, { seasonal: SNOW_ON({ mode: 'activity', flakesPerPacket: 3 }) });
    await h.goto();
    await waitSnow(h);
    const s = await h.page.evaluate(state);
    assert(s.label && s.snowLabel && s.controller && s.snow && s.snowPane && s.canvas, 'both toggles, both controllers: ' + JSON.stringify(s));
    const labels = await h.page.evaluate(() => ['liveSeasonalLabel', 'liveSnowLabel'].map((id) => document.getElementById(id).textContent.trim()));
    assert(labels[0] === 'Santa' && labels[1] === 'Snow', 'labels ' + JSON.stringify(labels));
    assert(await h.page.evaluate(() => document.getElementById('liveSnowToggle').checked), 'snow on by default');
    assert(await h.page.evaluate(() => document.getElementById('liveSeasonalCanvas').parentElement === window._liveGetMap().getPane('seasonalSnow')), 'the canvas is in the snow pane');
    assert(await rafIn(h, 1000) === 0, 'idle before packets: no rAF');
    assert((await h.page.evaluate(snowState)).count === 0, 'no flake before packets');
    await shortPackets(h, 10);
    await h.page.waitForFunction(() => window._liveSnow().count() >= 3, null, { timeout: 5000 });
    assert((await h.page.evaluate(snowState)).running, 'snowing');
    assert(await rafIn(h, 500) > 5, 'it animates');
    await h.page.waitForFunction(() => window._liveSnow().count() === 0 && !window._liveSnow().running(), null, { timeout: 60000 });
    assert(await rafIn(h, 1500) === 0, 'the packets stopped: no rAF');
    assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' || '));
    await h.ctx.close();
  });

  await step('snow, constant: it keeps snowing without packets; maxFlakes holds in a burst', async () => {
    const h = await open(browser, { seasonal: SNOW_ON({ mode: 'constant', baseRate: 10, flakesPerPacket: 10, maxFlakes: 40 }) });
    await h.goto();
    await waitSnow(h);
    assert((await h.page.evaluate(snowState)).mode === 'constant');
    await h.page.waitForFunction(() => window._liveSnow().count() >= 10, null, { timeout: 5000 });
    await h.page.waitForTimeout(3000); // kept fixed: it must keep snowing over time (#2017)
    const s = await h.page.evaluate(snowState);
    assert(s.running && s.count > 0, 'still snowing: ' + JSON.stringify(s));
    assert(await rafIn(h, 500) > 5, 'the loop runs');
    await shortPackets(h, 50);
    await h.page.waitForTimeout(400); // kept fixed: the cap must hold, a late burst has to show (#2017)
    const n = await h.page.evaluate(() => { const c = []; for (let i = 0; i < 5; i++) c.push(window._liveSnow().count()); return Math.max.apply(null, c); });
    assert(n <= 40, 'the cap: ' + n);
    await h.ctx.close();
  });

  await step('the Santa and Snow toggles are independent and saved apart', async () => {
    const h = await open(browser, { seasonal: SNOW_ON({ mode: 'constant' }) });
    await h.goto();
    await waitSnow(h);
    await h.page.click('#liveSnowToggle', { force: true }).catch(() => h.page.evaluate(() => document.getElementById('liveSnowToggle').click()));
    let s = await h.page.evaluate(state);
    assert(!s.snow && !s.canvas && s.controller, 'snow off, Santa on: ' + JSON.stringify(s));
    assert(await h.page.evaluate(() => document.getElementById('liveSeasonalToggle').checked), 'the Santa toggle untouched');
    assert(await h.page.evaluate(() => [localStorage.getItem('live-seasonal-snow-off'), localStorage.getItem('live-seasonal-off')].join()) === 'true,', 'only snow saved off');
    await h.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); document.getElementById('liveSnowToggle').click(); });
    s = await h.page.evaluate(state);
    assert(s.snow && s.canvas && !s.controller, 'snow on, Santa off: ' + JSON.stringify(s));
    assert(await h.page.evaluate(() => [localStorage.getItem('live-seasonal-snow-off'), localStorage.getItem('live-seasonal-off')].join()) === 'false,true', 'saved apart');
    await h.goto();
    await waitSnow(h);
    s = await h.page.evaluate(state);
    assert(s.snow && !s.controller && s.label && !s.checked, 'a reload keeps both choices: ' + JSON.stringify(s));
    await h.ctx.close();
  });

  await step('the snow sits under an open popup and never takes a click', async () => {
    const h = await open(browser, { seasonal: SNOW_ON({ mode: 'activity' }) });
    await h.goto();
    await waitSnow(h);
    const z = await h.page.evaluate(() => {
      const map = window._liveGetMap();
      const snow = map.getPane('seasonalSnow'), pop = map.getPane('popupPane'), tip = map.getPane('tooltipPane');
      const zi = (e) => Number(getComputedStyle(e).zIndex);
      return { sibling: snow.parentElement === pop.parentElement && snow.parentElement === tip.parentElement,
        snow: zi(snow), tip: zi(tip), pop: zi(pop), pe: getComputedStyle(document.getElementById('liveSeasonalCanvas')).pointerEvents };
    });
    assert(z.sibling && z.snow < z.tip && z.tip < z.pop && z.pe === 'none', 'under tooltips and popups: ' + JSON.stringify(z));
    // Idle in activity mode, so no frame clears it: paint the whole canvas
    // with the snow colour, then open a popup in the middle of the map.
    const g = await h.page.evaluate(() => {
      const map = window._liveGetMap();
      const c = document.getElementById('liveSeasonalCanvas');
      const ctx = c.getContext('2d');
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--seasonal-snow').trim();
      ctx.fillRect(0, 0, c.width, c.height);
      const div = document.createElement('div');
      div.id = 'snowPopupBody'; div.style.width = '160px'; div.style.height = '90px';
      const size = map.getSize();
      window.L.popup({ autoPan: false }).setLatLng(map.containerPointToLatLng([size.x / 2, size.y / 2])).setContent(div).openOn(map);
      const b = div.getBoundingClientRect(), m = map.getContainer().getBoundingClientRect();
      const inMap = (x, y) => { const e = document.elementFromPoint(x, y); return !!e && map.getContainer().contains(e) && !e.closest('.leaflet-popup, .leaflet-control'); };
      const outside = [[m.left + 40, m.top + m.height / 2], [m.right - 40, m.top + m.height / 2], [m.left + m.width / 2, m.bottom - 30],
        [m.left + m.width / 4, m.top + m.height / 4], [m.left + 3 * m.width / 4, m.top + 3 * m.height / 4]].filter((p) => inMap(p[0], p[1]));
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return { box: { x: b.left + 10, y: b.top + 10, width: b.width - 20, height: b.height - 20 }, outside, hit: hit && hit.id };
    });
    assert(g.hit === 'snowPopupBody', 'the popup is on top for the pointer: ' + g.hit);
    assert(g.outside.length > 0, 'a map point outside the popup');
    // Leaflet fades a popup in: wait until it is fully opaque.
    await h.page.waitForFunction(() => getComputedStyle(document.querySelector('.leaflet-popup')).opacity === '1', null, { timeout: 3000 });
    const shot = await h.page.screenshot();
    const px = await h.page.evaluate(async (o) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + o.b64;
      await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
      const snow = getComputedStyle(document.documentElement).getPropertyValue('--seasonal-snow').trim();
      ctx.fillStyle = snow; ctx.fillRect(0, 0, 1, 1);
      const ref = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
      ctx.drawImage(img, 0, 0);
      const at = (x, y) => Array.from(ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data).slice(0, 3);
      const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
      const out = o.outside.map((p) => near(at(p[0], p[1]), ref));
      const b = o.box, data = ctx.getImageData(Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)).data;
      let snowy = 0, first = null, uniform = true;
      for (let i = 0; i < data.length; i += 4) {
        const p = [data[i], data[i + 1], data[i + 2]];
        if (near(p, ref)) snowy++;
        if (!first) first = p; else if (!near(p, first)) uniform = false;
      }
      return { ref, out, snowy, uniform, first };
    }, { b64: shot.toString('base64'), box: g.box, outside: g.outside });
    assert(px.out.some(Boolean), 'the snow canvas shows on the map: ' + JSON.stringify(px));
    assert(px.snowy === 0 && px.uniform, 'not one snow pixel inside the popup: ' + JSON.stringify(px));
    await h.ctx.close();
  });

  await step('master switch off with both effects on: nothing at all', async () => {
    const h = await open(browser, { seasonal: { enabled: false, santa: { enabled: true }, snow: { enabled: true, mode: 'constant' } } });
    await h.goto();
    await shortPackets(h, 10);
    const s = await longHopFliesNothing(h);
    assert(!s.label && !s.snowLabel && !s.controller && !s.snow && !s.pane && !s.snowPane && !s.canvas && !s.santas, JSON.stringify(s));
    assert(await rafIn(h, 1000) === 0 && await h.page.evaluate(() => window.__santaRaf) === 0, 'no rAF');
    await h.ctx.close();
  });

  await step('Santa still flies with constant snow; one rAF per frame for both', async () => {
    const h = await open(browser, { seasonal: SNOW_ON({ mode: 'constant', baseRate: 10 }) });
    await h.goto();
    await waitSnow(h);
    await h.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 5000 });
    const r = await pickRoute(h.page, { visible: true });
    await startTrack(h.page);
    await flyRoute(h, r);
    const n = await h.page.evaluate(() => new Promise((res) => {
      const a = window.__santaRaf; let frames = 0; const t0 = performance.now();
      (function f() { frames++; if (performance.now() - t0 < 800) requestAnimationFrame(f); else res({ seasonal: window.__santaRaf - a, frames }); })();
    }));
    assert(n.seasonal <= n.frames + 2, 'Santa and snow share the frame: ' + JSON.stringify(n));
    const tr = await endTrack(h.page);
    await checkFollows(h.page, tr, r);
    assert((await h.page.evaluate(snowState)).running, 'still snowing after the flight');
    assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' || '));
    await h.ctx.close();
  });

  await step('reduced motion: both toggles off and disabled with the reason, followed live', async () => {
    const h = await open(browser, { seasonal: SNOW_ON({ mode: 'constant' }), reducedMotion: true });
    await h.goto();
    const read = () => h.page.evaluate(() => ['liveSeasonal', 'liveSnow'].map((k) => {
      const t = document.getElementById(k + 'Toggle'), l = document.getElementById(k + 'Label');
      return { shown: getComputedStyle(l).display !== 'none', checked: t.checked, disabled: t.disabled, title: l.title };
    }));
    let t = await read();
    assert(t.every((x) => x.shown && !x.checked && x.disabled && /reduced motion/i.test(x.title)), JSON.stringify(t));
    assert(/reduced motion/i.test(await h.page.evaluate(() => document.getElementById('snowDesc').textContent)), 'for screen readers too');
    let s = await h.page.evaluate(state);
    assert(!s.snow && !s.canvas && !s.controller, 'nothing runs: ' + JSON.stringify(s));
    await h.page.emulateMedia({ reducedMotion: 'no-preference' });
    await waitSnow(h);
    t = await read();
    assert(t.every((x) => x.checked && !x.disabled && !/reduced/i.test(x.title)), 'both back: ' + JSON.stringify(t));
    await h.page.emulateMedia({ reducedMotion: 'reduce' });
    await untilState(h.page, (x) => !x.snow && !x.canvas && !x.controller, 300);
    s = await h.page.evaluate(state);
    assert(!s.snow && !s.canvas && !s.controller, 'off again: ' + JSON.stringify(s));
    assert(await h.page.evaluate(() => localStorage.getItem('live-seasonal-snow-off')) === null, 'the saved choice is untouched');
    await h.ctx.close();
  });

  await step('375x560 phone: the snow canvas takes the map size and snows; resize follows', async () => {
    const h = await open(browser, { viewport: { width: 375, height: 560 }, touch: true, seasonal: SNOW_ON({ mode: 'constant' }) });
    await h.goto();
    await waitSnow(h);
    await h.page.waitForFunction(() => window._liveSnow().count() > 0, null, { timeout: 5000 });
    const size = () => h.page.evaluate(() => {
      const c = document.getElementById('liveSeasonalCanvas'), m = window._liveGetMap().getContainer();
      return { cw: c.width, ch: c.height, mw: m.clientWidth, mh: m.clientHeight };
    });
    let z = await size();
    assert(z.cw === z.mw && z.ch === z.mh, 'canvas = map: ' + JSON.stringify(z));
    await h.page.setViewportSize({ width: 560, height: 375 });
    await within(500, left => h.page.waitForFunction(() => { const c = document.getElementById('liveSeasonalCanvas'), m = window._liveGetMap().getContainer(); return c.width === m.clientWidth && c.height === m.clientHeight && m.clientWidth <= 560; }, null, { timeout: left })); // #2017: within the old 500 ms
    z = await size();
    assert(z.cw === z.mw && z.ch === z.mh, 'after a resize: ' + JSON.stringify(z));
    assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' || '));
    await h.ctx.close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
