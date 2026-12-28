/**
 * E2E (#1017, review F6 of #1093): a vertical touch-scroll that starts on
 * a Predicted-reach slider scrolls the panel and leaves the slider's value
 * (and the link's reach params) alone; a deliberate horizontal drag and a
 * tap on the track still change it; the panel can return to the owner's
 * values. Real touch input (CDP Input.dispatchTouchEvent, which goes
 * through the compositor and so honours `touch-action`), phone viewports
 * 375×560 and 360×640, and the desktop mouse path unchanged.
 *
 * The CI server has no terrain, so the same mocks as the #1017 M4 suite
 * answer /api/config/client and the coverage endpoints (an owner station
 * with 30.5 dBm, 8 dBi and 1.5 dB cable loss).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1017-reach-slider-touch-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { openReachAdvanced } = require('./tests/reach-advanced');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SHOTS_DIR || '';
const COVERAGE_PATH = '/api/terrain/coverage';
const RASTER_PATH = '/api/terrain/coverage/raster';
const PROFILE_PATH = '/api/terrain/profile';
// A positioned repeater of the e2e fixture, so the Map page's own node lookup finds it.
const PK = '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9';
const PK_NAME = 'KN6PLV-BrkOxfLA-Yebes';
const PK_POS = [37.888, -122.268];
const AARHUS = { lat: 56.1629, lon: 10.2039 };
const RADIO = { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -130 };
const COVERAGE_BLOCK = {
  enabled: true, maxRadiusKm: 40, radiusKm: 20, resolutionM: 30, rxHeightM: 2,
  pointAntenna: { m: 2, source: 'point-default' }, radio: RADIO, dhm: false,
  environmentLossDb: 0, model: 'delta', models: ['bullington', 'delta'],
};
const ATTRIBUTION = 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0';
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort', minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]], attribution: ATTRIBUTION,
};
// Owner: 30.5 + 8 + 3 − 1.5 + 130 = 170 dB at boresight; operator 158 dB.
const STATION = { txPowerDbm: 30.5, antennaGainDbi: 8, lossDb: 1.5, azimuthDeg: 90, beamwidthDeg: 60, beamwidthAssumed: true };
// East at 150 dB: +20 owner (good), +8 operator (marginal). West at 155 dB:
// 170 − 20 − 155 = −5 owner (none), +3 operator (marginal).
const REACH = {
  roles: ['repeater', 'room'], budgetDb: 170, counts: { good: 1, marginal: 0, weak: 0, none: 1 }, omitted: 0, noTerrain: 0,
  nodes: [
    { pubkey: 'e1'.repeat(32), name: 'East mast', role: 'repeater', distanceKm: 9, heightM: 10, heightSource: 'role-default', lossDb: 150, bearingDeg: 90 },
    { pubkey: 'f1'.repeat(32), name: 'West mast', role: 'repeater', distanceKm: 9, heightM: 10, heightSource: 'role-default', lossDb: 155, bearingDeg: 270 },
  ],
};
const LINK_LINE = 'Path loss 122 dB · margin A→B +19 dB, B→A +11 dB (sensitivity −130 dBm, 25 dB environment loss).'
  + ' A: owner\'s radio, 30 dBm, 8 dBi, 1 dB cable loss, aimed 135° (0 dB toward B).';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64');
const P = '56.17000,10.12000,56.12000,10.22000';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function mercY(lat) { return Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)); }
function latOfMercY(y) { return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI; }

/* A 200 × 200 loss raster: 136 + 20·log10(d km) dB, the same both ways: 155.5 dB 9.5 km out. */
function raster(c, radiusKm) {
  const W = 200, H = 200;
  const dLat = radiusKm / 111.2 * 1.05, dLon = dLat / Math.cos(c.lat * Math.PI / 180);
  const s = c.lat - dLat, n = c.lat + dLat, w = c.lon - dLon, e = c.lon + dLon;
  const y0 = mercY(n), y1 = mercY(s);
  const bytes = Buffer.alloc(W * H);
  for (let row = 0; row < H; row++) {
    const lat = latOfMercY(y0 + (y1 - y0) * (row + 0.5) / H);
    for (let col = 0; col < W; col++) {
      const lon = w + (e - w) * (col + 0.5) / W;
      const d = Math.hypot((lat - c.lat) * 111.2, (lon - c.lon) * 111.2 * Math.cos(c.lat * Math.PI / 180));
      bytes[row * W + col] = d <= radiusKm ? Math.max(0, Math.min(254, Math.round((136 + 20 * Math.log10(Math.max(d, 0.05)) - 60) / 0.5))) : 255;
    }
  }
  return { bytes, W, H, bounds: [[s, w], [n, e]] };
}

function profile(q) {
  const end = (side, radio) => {
    let ll = (q.get(side) || '').split(',').map(Number);
    if (ll.length !== 2 || !ll.every(isFinite)) ll = PK_POS; // a node end
    return { lat: ll[0], lon: ll[1], kind: 'point', groundM: 30, antennaM: 10, antennaSource: 'point-default', assumed: true, radio };
  };
  const N = 101, D = 8400, samples = [];
  for (let i = 0; i < N; i++) samples.push({ d: D * i / (N - 1), dtm: 30 + 20 * Math.exp(-Math.pow((i - 50) / 9, 2)) });
  return {
    a: end('a', { txPowerDbm: 30, gainDbi: 8, cableLossDb: 1, azimuthDeg: 135, beamwidthDeg: 60, beamwidthAssumed: true, patternDb: -0.1, source: 'owner',
      ownerStated: ['txPowerDbm', 'gainDbi', 'cableLossDb'] }),
    b: end('b', { txPowerDbm: 22, gainDbi: 3, cableLossDb: 0, source: 'operator' }),
    distanceM: D, stepM: 84, sampleCount: N, model: 'dtm', coverage: { state: 'full', pct: 100, firstGapM: null }, samples,
    physics: { freqMHz: 869.618, freqSource: 'firmware', lambdaM: 0.34474, k: 4 / 3, kSource: 'default', f1MaxM: 13.4 },
    verdict: { state: 'clear', model: 'dtm', criterion: 0.6, worstClearanceM: 8, worstAtM: 4200, worstF1Fraction: 0.9 },
    attribution: ATTRIBUTION,
    link: { lossDb: 121.7, model: 'delta-bullington-p526-v1', sensitivityDbm: -130, environmentLossDb: 25, marginABDb: 19.2, marginBADb: 11.2 },
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1017 M4 station values against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: !!o.touch, isMobile: !!o.touch });
    const rec = { consoleErrors: [], api: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.coverage = COVERAGE_BLOCK;
      config.dhm = Object.assign({}, DHM_BLOCK);
      await route.fulfill({ response, json: config });
    });
    let ras = null;
    await ctx.route(url => new URL(url).pathname === COVERAGE_PATH, async (route) => {
      const u = new URL(route.request().url());
      const r = Number(u.searchParams.get('r') || 20);
      ras = raster(AARHUS, r);
      const key = 'a'.repeat(32);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        key, center: { lat: AARHUS.lat, lon: AARHUS.lon, kind: 'node', role: 'repeater', groundM: 34.2 },
        params: { radiusKm: r, resolutionM: 30, txHeightM: 10, txHeightSource: 'role-default', txAssumed: true,
          rxHeightM: 2, rxHeightSource: 'default', freqMHz: 869.618, freqSource: 'firmware', k: 4 / 3, kSource: 'default',
          model: 'delta-bullington-p526-v1' },
        raster: { url: RASTER_PATH + '?key=' + key, width: ras.W, height: ras.H, bounds: ras.bounds, encoding: 'loss-u8',
          lossBaseDb: 60, lossStepDb: 0.5, noData: 255, coveredPct: 100, bytes: ras.bytes.length },
        sources: [{ id: 'dhm-dtm', resolutionM: 30, model: 'dtm' }], reach: REACH, station: STATION,
      }) });
    });
    await ctx.route(url => new URL(url).pathname === RASTER_PATH, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: ras.bytes });
    });
    await ctx.route(url => new URL(url).pathname === PROFILE_PATH, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(profile(new URL(route.request().url()).searchParams)) });
    });
    await ctx.route(url => new URL(url).pathname === '/api/map/dhm/wms', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    });
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('meshcore-map-clustering', 'false');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', e => rec.consoleErrors.push(String(e)));
    page.on('request', r => { if (/\/api\//.test(r.url())) rec.api.push(r.url()); });
    page.on('response', r => { if (r.status() === 404) rec.consoleErrors.push('404 ' + r.url()); });
    return { ctx, page, rec };
  }

  async function openReach(page) {
    await page.goto(`${BASE}/#/map?reach=${PK}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="reach-panel"]:not([hidden])', { timeout: 20000 });
    await page.waitForFunction(() => /\(owner\)/.test((document.querySelector('[data-testid="reach-power-value"]') || {}).textContent || '')
      && !document.querySelector('[data-testid="reach-panel"].is-busy'), null, { timeout: 15000 });
    await page.waitForTimeout(150);
    // #1833: the sliders are under Advanced.
    await openReachAdvanced(page);
  }

  const SLIDERS = ['power', 'txgain', 'rxgain', 'loss', 'sens', 'env'];
  const sel = (n) => `[data-testid="reach-${n}"]`;
  const text = (page, id) => page.textContent(`[data-testid="${id}"]`);
  const values = (page) => page.evaluate((names) => names.map(n => document.querySelector('[data-testid="reach-' + n + '"]').value), SLIDERS);
  const labels = (page) => page.evaluate((names) => names.map(n => document.querySelector('[data-testid="reach-' + n + '-value"]').textContent), SLIDERS);
  const reachParams = (page) => page.evaluate(() => (location.hash.split('?')[1] || '').split('&').filter(p => /^r(pwr|gtx|grx|loss|sens|env)=/.test(p)).sort().join('&'));

  /* swipe sends one real touch stroke from (x0,y0) to (x1,y1) through CDP. */
  async function swipe(cdp, x0, y0, x1, y1, steps) {
    const pt = (x, y) => [{ x, y, id: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(x0, y0) });
    for (let i = 1; i <= steps; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps) });
      await new Promise(r => setTimeout(r, 16));
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await new Promise(r => setTimeout(r, 450));
  }

  /* thumbAt: where the thumb of slider n is on screen, after the panel was
   * scrolled so that the slider sits mid-panel; plus the panel's scroll
   * state and the direction a finger must move to scroll it. */
  async function aim(page, n) {
    return page.evaluate((id) => {
      const panel = document.querySelector('[data-testid="reach-panel"]');
      const input = document.querySelector('[data-testid="reach-' + id + '"]');
      const pr = panel.getBoundingClientRect(), ir0 = input.getBoundingClientRect();
      panel.scrollTop += (ir0.top + ir0.height / 2) - (pr.top + pr.height / 2);
      const ir = input.getBoundingClientRect();
      const frac = (Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min));
      const x = ir.left + 8 + (ir.width - 16) * frac;
      return { x, y: ir.top + ir.height / 2, left: ir.left, width: ir.width, scrollTop: panel.scrollTop,
        canScrollDown: panel.scrollTop + panel.clientHeight < panel.scrollHeight - 80, canScrollUp: panel.scrollTop > 80 };
    }, n);
  }
  const panelTop = (page) => page.evaluate(() => document.querySelector('[data-testid="reach-panel"]').scrollTop);

  for (const v of [{ name: '375x560', viewport: { width: 375, height: 560 } }, { name: '360x640', viewport: { width: 360, height: 640 } }]) {
    const { ctx, page, rec } = await newCtx({ viewport: v.viewport, touch: true });
    const cdp = await ctx.newCDPSession(page);
    await openReach(page);
    const start = { values: await values(page), labels: await labels(page), params: await reachParams(page) };

    await step(v.name + ': starts from the owner\'s values (owner labels on power, gain, loss)', async () => {
      assert(start.labels[0] === '30.5 dBm (owner)' && start.labels[1] === '8 dBi (owner)' && start.labels[3] === '1.5 dB (owner)', JSON.stringify(start.labels));
    });

    for (const n of SLIDERS) {
      await step(`${v.name}: a vertical swipe starting on the ${n} slider\'s track scrolls the panel and keeps every value and URL param`, async () => {
        const a = await aim(page, n);
        const dy = a.canScrollDown ? -90 : 90; // finger up scrolls down
        assert(a.canScrollDown || a.canScrollUp, 'panel cannot scroll here: ' + JSON.stringify(a));
        const before = await panelTop(page);
        // Start on the track, well away from the thumb: Chromium takes that as a
        // press on the track and moves the value, scroll or not (review F6).
        const x0 = a.x - a.left < a.width / 2 ? a.left + a.width * 0.8 : a.left + a.width * 0.2;
        await swipe(cdp, x0, a.y, x0 + 6, a.y + dy, 12);
        const after = await panelTop(page);
        await page.waitForTimeout(500); // the hash write is debounced
        assert(Math.abs(after - before) > 20, 'panel did not scroll: ' + before + ' → ' + after);
        const now = { values: await values(page), labels: await labels(page), params: await reachParams(page) };
        assert(JSON.stringify(now.values) === JSON.stringify(start.values), 'values ' + JSON.stringify(now.values) + ' vs ' + JSON.stringify(start.values));
        assert(JSON.stringify(now.labels) === JSON.stringify(start.labels), 'labels ' + JSON.stringify(now.labels));
        assert(now.params === '', 'URL params ' + now.params);
      });
    }

    await step(v.name + ': a deliberate horizontal drag on the thumb changes the value', async () => {
      const a = await aim(page, 'loss');
      const before = Number((await values(page))[3]);
      await swipe(cdp, a.x, a.y, a.x + 60, a.y, 12);
      await page.waitForTimeout(500);
      const after = Number((await values(page))[3]);
      assert(after > before, 'cable loss ' + before + ' → ' + after);
      assert(!/\(owner\)/.test(await text(page, 'reach-loss-value')), 'owner label stayed');
      assert(/rloss=/.test(await reachParams(page)), 'rloss not in the link');
    });

    await step(v.name + ': a tap on the track changes the value', async () => {
      const a = await aim(page, 'power');
      const before = Number((await values(page))[0]);
      await page.touchscreen.tap(a.left + a.width * 0.2, a.y);
      await page.waitForTimeout(500);
      const after = Number((await values(page))[0]);
      assert(after < before - 5, 'power ' + before + ' → ' + after);
    });

    await step(v.name + ': "Reset to the owner\'s values" returns every owner value and label', async () => {
      await page.evaluate(() => document.querySelector('[data-testid="reach-owner-reset"]').scrollIntoView({ block: 'center' }));
      assert(!(await page.$eval('[data-testid="reach-owner-reset"]', e => e.disabled)), 'reset disabled after a change');
      await page.tap('[data-testid="reach-owner-reset"]');
      await page.waitForTimeout(500);
      const now = { values: await values(page), labels: await labels(page) };
      assert(JSON.stringify(now.values) === JSON.stringify(start.values), 'values ' + JSON.stringify(now.values));
      assert(JSON.stringify(now.labels) === JSON.stringify(start.labels), 'labels ' + JSON.stringify(now.labels));
      assert(await reachParams(page) === '', 'URL params ' + await reachParams(page));
      assert(await page.$eval('[data-testid="reach-owner-reset"]', e => e.disabled), 'reset still enabled');
    });

    await step(v.name + ': switching the owner\'s values off and on again also returns the owner\'s values', async () => {
      const a = await aim(page, 'txgain');
      await swipe(cdp, a.x, a.y, a.x + 60, a.y, 12);
      assert(!/\(owner\)/.test(await text(page, 'reach-txgain-value')), 'slider did not move');
      await page.evaluate(() => document.querySelector('[data-testid="reach-owner-toggle"]').scrollIntoView({ block: 'center' }));
      await page.tap('[data-testid="reach-owner-toggle"]');
      await page.tap('[data-testid="reach-owner-toggle"]');
      await page.waitForTimeout(500);
      assert(JSON.stringify(await labels(page)) === JSON.stringify(start.labels), 'labels ' + JSON.stringify(await labels(page)));
    });

    await step(v.name + ': no console error, no horizontal scroll', async () => {
      assert(rec.consoleErrors.length === 0, rec.consoleErrors.join('\n'));
      const sw = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(sw <= 0, 'horizontal scroll ' + sw);
    });
    await ctx.close();
  }

  // Desktop mouse: unchanged — a click on the track and a thumb drag move the value, reset restores.
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 860 } });
    await openReach(page);
    const start = { values: await values(page), labels: await labels(page) };
    await step('desktop: a mouse drag on the thumb changes the value; reset restores the owner\'s values', async () => {
      const a = await aim(page, 'loss');
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.mouse.move(a.x + 50, a.y, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      assert(Number((await values(page))[3]) > Number(start.values[3]), 'no change: ' + JSON.stringify(await values(page)));
      await page.click('[data-testid="reach-owner-reset"]');
      await page.waitForTimeout(400);
      assert(JSON.stringify(await labels(page)) === JSON.stringify(start.labels), JSON.stringify(await labels(page)));
    });
    await step('desktop: a click on the track changes the value', async () => {
      const a = await aim(page, 'power');
      await page.mouse.click(a.left + a.width * 0.2, a.y);
      await page.waitForTimeout(400);
      assert(Number((await values(page))[0]) < Number(start.values[0]) - 5, JSON.stringify(await values(page)));
    });
    await step('desktop: no console error', async () => { assert(rec.consoleErrors.length === 0, rec.consoleErrors.join('\n')); });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
