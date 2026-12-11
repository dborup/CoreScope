/**
 * E2E: Live seasonal overlay (snow + sleigh), live-seasonal.js and the
 * shared canvas overlay live-overlay.js.
 *
 * The browser clock is installed at a fixed date (page.clock.install, then
 * running in real time), so the date window does not depend on when CI runs.
 * The app's WebSocket is replaced with page.routeWebSocket, which sends the
 * packet frames.
 *
 *   1. Inside the window (Dec 15) at 1280x800: one canvas, pointer-events
 *      none, the ❄️ toggle visible and on; injected packets reach the
 *      effect (one onPacket per packet group) and raise the flake count; a
 *      flood stays at or under the 300 cap.
 *   2. A packet with 9 resolved hops flies the sleigh: one .live-santa in
 *      the seasonalSanta pane (pointer-events none, under the popup pane);
 *      a second long packet during the flight adds no second sleigh.
 *   3. Popups stay clickable: a Leaflet popup opened under the snow (and a
 *      flying sleigh) takes the click on its button.
 *   4. VCR: a rewind replays stubbed DB packets; they reach the effect in
 *      REPLAY mode.
 *   5. The toggle off removes the canvas and schedules no further rAF from
 *      the overlay; it is saved, so a reload starts off with no canvas and
 *      the toggle unchecked.
 *   6. Outside the window (Nov 15): no canvas, no toggle, no controller,
 *      even with packets. The kill switch (enabled:false) does the same
 *      inside the window.
 *   7. Reduced motion: the toggle shows, no canvas, no falling snow.
 *   8. A 375x560 touch phone: canvas, flood stays at or under 120.
 *   9. Leaving Live removes the canvas and the controller; no page error.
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

const IN_WINDOW = new Date(2026, 11, 15, 12, 0, 0);   // Dec 15, local
const OUT_WINDOW = new Date(2026, 10, 15, 12, 0, 0);  // Nov 15, local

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

async function open(browser, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(Object.assign({ viewport: opts.viewport || { width: 1280, height: 800 } },
    opts.touch ? { hasTouch: true, isMobile: true } : {}, opts.reducedMotion ? { reducedMotion: 'reduce' } : {}));
  const h = { ctx, sockets: [], errors: [] };
  if (opts.seasonal) {
    await ctx.route(/\/api\/config\/client(\?|$)/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.seasonal = opts.seasonal;
      await route.fulfill({ response: res, json: body });
    });
  }
  await ctx.routeWebSocket(/.*/, (ws) => { h.sockets.push(ws); });
  const page = await ctx.newPage();
  await page.clock.install({ time: opts.time || IN_WINDOW });
  if (opts.storageOff) await page.addInitScript(() => localStorage.setItem('live-seasonal-off', 'true'));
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
  // spy counts onPacket calls of the current controller, with the VCR mode.
  h.spy = () => page.evaluate(() => {
    const s = window._liveSeasonal();
    window.__seasonalCalls = [];
    const orig = s.onPacket;
    s.onPacket = function (hops, route) {
      window.__seasonalCalls.push({ hops, route: route ? route.length : 0, mode: window._liveVCR().mode });
      return orig.apply(this, arguments);
    };
  });
  return h;
}

function state() {
  const c = document.getElementById('liveSeasonalCanvas');
  const label = document.getElementById('liveSeasonalLabel');
  const toggle = document.getElementById('liveSeasonalToggle');
  const s = window._liveSeasonal && window._liveSeasonal();
  return {
    canvas: !!c, pe: c ? getComputedStyle(c).pointerEvents : null,
    canvases: document.querySelectorAll('#liveSeasonalCanvas').length,
    label: !!label && getComputedStyle(label).display !== 'none',
    checked: !!toggle && toggle.checked,
    controller: !!s, count: s ? s.snowCount() : 0, running: s ? s.snowRunning() : false,
    santas: document.querySelectorAll('.live-santa').length,
  };
}

// hopPrefixes: n positioned nodes' 3-byte prefixes, nearest the map centre
// first so the route stays on screen.
async function hopPrefixes(page, n) {
  return page.evaluate((n) => {
    const map = window._liveGetMap();
    const c = map.getCenter();
    const nodes = Object.values(window._liveNodeData()).filter((x) => x.lat && x.lon && x.public_key)
      .sort((a, b) => map.distance(c, [a.lat, a.lon]) - map.distance(c, [b.lat, b.lon]));
    const seen = new Set(), out = [];
    for (const x of nodes) {
      const p = x.public_key.slice(0, 6).toLowerCase();
      if (seen.has(p)) continue;
      seen.add(p); out.push(p);
      if (out.length === n) break;
    }
    return out;
  }, n);
}

async function maxCountWhileFlooding(h, n, perBatch) {
  let max = 0;
  for (let sent = 0; sent < n; sent += perBatch) {
    const batch = [];
    for (let i = 0; i < perBatch; i++) batch.push(packet([]));
    await h.send(batch);
    await h.page.waitForTimeout(40);
    max = Math.max(max, (await h.page.evaluate(state)).count);
  }
  for (let i = 0; i < 10; i++) { await h.page.waitForTimeout(100); max = Math.max(max, (await h.page.evaluate(state)).count); }
  return max;
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('Live seasonal overlay E2E against ' + BASE);

  // 1-5: desktop inside the window.
  const d = await open(browser, {});
  await d.goto();

  await step('inside the window: one canvas, pointer-events none, the toggle on', async () => {
    await d.page.waitForFunction(() => !!document.getElementById('liveSeasonalCanvas'), null, { timeout: 5000 });
    const s = await d.page.evaluate(state);
    assert(s.canvases === 1, 'one canvas: ' + JSON.stringify(s));
    assert(s.pe === 'none', 'pointer-events ' + s.pe);
    assert(s.label && s.checked, 'toggle visible and on: ' + JSON.stringify(s));
    assert(s.running, 'base snowfall runs');
  });

  await step('injected packets reach the effect and raise the flake count', async () => {
    await d.spy();
    await d.page.waitForTimeout(500);
    const before = (await d.page.evaluate(state)).count;
    const batch = [];
    for (let i = 0; i < 20; i++) batch.push(packet([]));
    await d.send(batch);
    await d.page.waitForFunction(() => window.__seasonalCalls.length >= 20, null, { timeout: 5000 });
    const after = (await d.page.evaluate(state)).count;
    assert(after >= before + 20, 'flakes ' + before + ' -> ' + after);
  });

  await step('a flood stays at or under the 300 cap', async () => {
    const max = await maxCountWhileFlooding(d, 900, 30);
    assert(max <= 300, 'max ' + max);
    assert(max >= 200, 'heavy traffic gives heavy snow: ' + max);
  });

  await step('a 9-hop packet flies one sleigh in its own pane, under popups', async () => {
    const hops = await hopPrefixes(d.page, 9);
    assert(hops.length === 9, 'fixture has 9 positioned nodes: ' + hops.length);
    await d.send(packet(hops));
    await d.page.waitForFunction(() => document.querySelectorAll('.live-santa').length === 1, null, { timeout: 5000 });
    const calls = await d.page.evaluate(() => window.__seasonalCalls.slice(-1)[0]);
    assert(calls.hops >= 9 && calls.route >= 2, 'route passed: ' + JSON.stringify(calls));
    const pane = await d.page.evaluate(() => {
      const p = window._liveGetMap().getPane('seasonalSanta');
      const pop = window._liveGetMap().getPane('popupPane');
      return { pe: getComputedStyle(p).pointerEvents, z: Number(getComputedStyle(p).zIndex), popZ: Number(getComputedStyle(pop).zIndex),
        santaPe: getComputedStyle(document.querySelector('.live-santa')).pointerEvents };
    });
    assert(pane.pe === 'none' && pane.santaPe === 'none', 'pointer-events: ' + JSON.stringify(pane));
    assert(pane.z < pane.popZ, 'under the popup pane: ' + JSON.stringify(pane));
    await d.send(packet(hops.slice().reverse()));
    await d.page.waitForTimeout(300);
    assert((await d.page.evaluate(state)).santas === 1, 'one sleigh at a time');
  });

  await step('popups stay clickable under the snow and the sleigh', async () => {
    const r = await d.page.evaluate(() => {
      const map = window._liveGetMap();
      const btn = document.createElement('button');
      btn.id = 'seasonalPopupBtn'; btn.textContent = 'Click me';
      btn.addEventListener('click', () => { window.__popupClicked = true; });
      window.L.popup().setLatLng(map.getCenter()).setContent(btn).openOn(map);
      const b = btn.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    });
    const hit = await d.page.evaluate((p) => { const e = document.elementFromPoint(p.x, p.y); return e && e.id; }, r);
    assert(hit === 'seasonalPopupBtn', 'hit ' + hit);
    await d.page.mouse.click(r.x, r.y);
    assert(await d.page.evaluate(() => window.__popupClicked === true), 'the popup button took the click');
    await d.page.evaluate(() => window._liveGetMap().closePopup());
  });

  await step('VCR rewind replays packets into the effect', async () => {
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

  await step('the toggle off removes the canvas and the rAF loop, and is saved', async () => {
    await d.page.evaluate(() => {
      window.__overlayRaf = 0;
      const orig = window.requestAnimationFrame;
      window.requestAnimationFrame = function (fn) {
        const st = new Error().stack || '';
        if (/live-overlay\.js|live-seasonal\.js/.test(st)) window.__overlayRaf++;
        return orig.call(window, fn);
      };
    });
    await d.page.waitForTimeout(300);
    assert(await d.page.evaluate(() => window.__overlayRaf) > 0, 'the wrapper sees the overlay loop while on');
    await d.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); });
    await d.page.evaluate(() => { window.__overlayRaf = 0; });
    await d.page.waitForTimeout(500);
    const s = await d.page.evaluate(state);
    assert(!s.canvas && !s.controller && s.santas === 0, 'all gone: ' + JSON.stringify(s));
    assert(await d.page.evaluate(() => window.__overlayRaf) === 0, 'no rAF from the overlay after off');
    await d.send([packet([]), packet([])]);
    await d.page.waitForTimeout(200);
    assert(!(await d.page.evaluate(state)).canvas, 'packets do not bring it back');
    assert(await d.page.evaluate(() => localStorage.getItem('live-seasonal-off')) === 'true', 'saved');
    await d.page.reload({ waitUntil: 'domcontentloaded' });
    await d.page.waitForFunction(() => window._liveGetMap && window._liveGetMap(), null, { timeout: 20000 });
    await d.page.evaluate(() => window.MeshConfigReady);
    await d.page.waitForFunction(() => getComputedStyle(document.getElementById('liveSeasonalLabel')).display !== 'none', null, { timeout: 5000 });
    const r = await d.page.evaluate(state);
    assert(!r.canvas && !r.checked && r.label, 'reload starts off: ' + JSON.stringify(r));
    await d.page.evaluate(() => { document.getElementById('liveSeasonalToggle').click(); });
    await d.page.waitForFunction(() => !!document.getElementById('liveSeasonalCanvas'), null, { timeout: 3000 });
  });

  await step('leaving Live removes the canvas and the controller', async () => {
    await d.page.evaluate(() => { location.hash = '#/packets'; });
    await d.page.waitForTimeout(800);
    const s = await d.page.evaluate(() => ({ c: !!document.getElementById('liveSeasonalCanvas'), s: !!(window._liveSeasonal && window._liveSeasonal()), santa: document.querySelectorAll('.live-santa').length }));
    assert(!s.c && !s.s && !s.santa, JSON.stringify(s));
    assert(d.errors.length === 0, 'page errors: ' + d.errors.join(' || '));
  });
  await d.ctx.close();

  await step('outside the window: no canvas, no toggle, no controller', async () => {
    const h = await open(browser, { time: OUT_WINDOW });
    await h.goto();
    await h.send([packet([]), packet([])]);
    await h.page.waitForTimeout(500);
    const s = await h.page.evaluate(state);
    assert(!s.canvas && !s.label && !s.controller, JSON.stringify(s));
    await h.ctx.close();
  });

  await step('kill switch: enabled:false inside the window shows nothing', async () => {
    const h = await open(browser, { seasonal: { enabled: false, from: '12-01', to: '01-06' } });
    await h.goto();
    const s = await h.page.evaluate(state);
    assert(!s.canvas && !s.label && !s.controller, JSON.stringify(s));
    await h.ctx.close();
  });

  await step('a configured window is honoured (11-01..11-30 on Nov 15)', async () => {
    const h = await open(browser, { time: OUT_WINDOW, seasonal: { enabled: true, from: '11-01', to: '11-30' } });
    await h.goto();
    await h.page.waitForFunction(() => !!document.getElementById('liveSeasonalCanvas'), null, { timeout: 5000 });
    await h.ctx.close();
  });

  await step('reduced motion: the toggle shows, no falling snow', async () => {
    const h = await open(browser, { reducedMotion: true });
    await h.goto();
    await h.send([packet([]), packet([])]);
    await h.page.waitForTimeout(400);
    const s = await h.page.evaluate(state);
    assert(s.label && !s.canvas && !s.controller, JSON.stringify(s));
    await h.ctx.close();
  });

  await step('375x560 phone: canvas, a flood stays at or under 120', async () => {
    const h = await open(browser, { viewport: { width: 375, height: 560 }, touch: true });
    await h.goto();
    await h.page.waitForFunction(() => !!document.getElementById('liveSeasonalCanvas'), null, { timeout: 5000 });
    const max = await maxCountWhileFlooding(h, 600, 30);
    assert(max <= 120 && max >= 80, 'max ' + max);
    assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' || '));
    await h.ctx.close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
