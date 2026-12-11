/**
 * E2E: Live seasonal overlay, Santa (live-seasonal.js).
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
 *   8. The default (no live.seasonal; served as enabled:false with
 *      minGapMinutes 10 and minHopKm 100) and enabled:false: no toggle, no
 *      controller, no pane, no sleigh. The old from/to keys are ignored.
 *  8b. A configured frequency (minGapMinutes 0.5, minHopKm 40): a 45-90 km
 *      hop, which the default 100 km ignores, flies; a second one right
 *      after it waits; one 30 s after the first start flies again, inside
 *      the 10 min the default would block.
 *   9. Reduced motion: the toggle shows off and disabled with the reason,
 *      nothing flies; switching the media query off and on again turns
 *      Santa on and off live.
 *  10. A 375x560 touch phone: the sleigh follows the route, no canvas.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-seasonal-overlay-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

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
    await page.waitForTimeout(300); // initSeasonal runs after the config promise
  };
  // spy records onPacket calls of the current controller: the long hop's
  // km (0 for none) and the VCR mode.
  h.spy = () => page.evaluate(() => {
    const s = window._liveSeasonal();
    window.__seasonalCalls = [];
    const orig = s.onPacket;
    s.onPacket = function (hop) {
      window.__seasonalCalls.push({ km: hop ? hop.km : 0, mode: window._liveVCR().mode });
      return orig.apply(this, arguments);
    };
  });
  return h;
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
  console.log('Live seasonal overlay (Santa) E2E against ' + BASE);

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
    await d.page.waitForTimeout(400);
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
    await d.page.waitForTimeout(150);
    assert((await d.page.evaluate(state)).santas === 1, 'one sleigh at a time');
    const tr = await endTrack(d.page);
    const total = await checkFollows(d.page, tr, r);
    console.log('    ' + r.nodes.length + ' nodes, long hop ' + r.km.toFixed(0) + ' km, flight ' + total.toFixed(0) + ' ms, ' + tr.pts.length + ' frames');
    await d.page.evaluate(() => { window.__santaRaf = 0; });
    await d.send(packet(r.hops));
    await d.page.waitForTimeout(1000);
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
    await d.page.evaluate(() => { window.__seasonalCalls.length = 0; });
    await d.page.click('#vcrRewindBtn');
    await d.page.waitForFunction(() => window.__seasonalCalls.filter((c) => c.mode === 'REPLAY').length >= 5, null, { timeout: 15000 });
    await d.page.evaluate(() => window._liveVcrResumeLive());
    await d.page.unroute(/\/api\/packets\?.*since=/);
  });

  await step('the toggle off removes a sleigh in flight and its rAF, and is saved', async () => {
    await toggleOffOn(d.page);
    const r = await pickRoute(d.page);
    await flyRoute(d, r);
    await d.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); window.__santaRaf = 0; });
    await d.page.waitForTimeout(400);
    const s = await d.page.evaluate(state);
    assert(!s.controller && s.santas === 0 && !s.checked && !s.canvas, 'all gone: ' + JSON.stringify(s));
    assert(await d.page.evaluate(() => window.__santaRaf) === 0, 'no rAF from the sleigh after off');
    await d.send(packet(r.hops));
    await d.page.waitForTimeout(400);
    assert((await d.page.evaluate(state)).santas === 0, 'a long hop flies nothing while off');
    assert(await d.page.evaluate(() => localStorage.getItem('live-seasonal-off')) === 'true', 'saved');
    await d.page.reload({ waitUntil: 'domcontentloaded' });
    await d.page.waitForFunction(() => window._liveGetMap && window._liveGetMap() && window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
    await d.page.evaluate(() => window.MeshConfigReady);
    await d.page.waitForFunction(() => getComputedStyle(document.getElementById('liveSeasonalLabel')).display !== 'none', null, { timeout: 5000 });
    const rr = await d.page.evaluate(state);
    assert(!rr.controller && !rr.checked && rr.label && !rr.disabled, 'reload starts off: ' + JSON.stringify(rr));
    await d.send(packet((await pickRoute(d.page)).hops));
    await d.page.waitForTimeout(400);
    assert((await d.page.evaluate(state)).santas === 0, 'no sleigh after the reload');
    await d.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); });
    await d.page.waitForFunction(() => !!(window._liveSeasonal && window._liveSeasonal()), null, { timeout: 3000 });
    assert(await d.page.evaluate(() => localStorage.getItem('live-seasonal-off')) === 'false', 'on is saved too');
  });

  await step('leaving Live with a sleigh in flight removes it and the controller', async () => {
    await flyRoute(d, await pickRoute(d.page));
    await d.page.evaluate(() => { location.hash = '#/packets'; });
    await d.page.waitForTimeout(800);
    const s = await d.page.evaluate(() => ({ s: !!(window._liveSeasonal && window._liveSeasonal()), santa: document.querySelectorAll('.live-santa').length }));
    assert(!s.s && !s.santa, JSON.stringify(s));
    assert(d.errors.length === 0, 'page errors: ' + d.errors.join(' || '));
  });
  await d.ctx.close();

  async function longHopFliesNothing(h) {
    await h.send(packet((await pickRoute(h.page)).hops));
    await h.page.waitForTimeout(700);
    return h.page.evaluate(state);
  }

  await step('the default (no live.seasonal on the server): nothing at all', async () => {
    const h = await open(browser, { seasonal: null });
    await h.goto();
    const cfg = await h.page.evaluate(() => window.MC_SEASONAL_CFG);
    assert(cfg && cfg.enabled === false && cfg.minGapMinutes === 10 && cfg.minHopKm === 100,
      'the server serves enabled:false with the default frequency: ' + JSON.stringify(cfg));
    const s = await longHopFliesNothing(h);
    assert(!s.label && !s.controller && !s.santas && !s.pane && !s.canvas, JSON.stringify(s));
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
    const h = await open(browser, { seasonal: { enabled: true, minGapMinutes: 0.5, minHopKm: 40 } });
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
    await h.page.waitForTimeout(700);
    assert((await h.page.evaluate(state)).santas === 0, 'inside the 30 s gap: no second flight yet');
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
    await h.page.waitForTimeout(300);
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

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
