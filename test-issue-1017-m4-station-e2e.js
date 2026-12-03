/**
 * E2E (#1017 M4): the owner's station values in the Predicted reach panel
 * and the terrain profile's link line, in a real browser.
 *
 * As in the #941 and #781 suites, the CI server has no terrain, so
 * /api/config/client is given the `coverage` and `dhm` blocks cmd/server
 * sends when they are served, and /api/terrain/coverage, its raster and
 * /api/terrain/profile are answered in the server's shapes: a node centre
 * whose response carries a `station` block (a yagi pointing east, 60°
 * beam assumed, owner power, gain and cable loss), two nodes in reach due
 * east and due west, and a profile with `link` and each end's `radio`.
 * Nothing here reaches a real network.
 *
 * Asserts, desktop 1280×860 and touch 375×560:
 *   1. the panel starts from the owner's values, marked "(owner)", and
 *      says where the antenna points;
 *   2. the raster east of the centre is coloured one class better than
 *      the same distance west (the pattern), and the chips count the east
 *      node good and the west one none;
 *   3. turning "Use the owner's values" off returns the operator's values,
 *      colours east and west alike and recounts the chips — with no new
 *      request; the choice survives a reload;
 *   4. the profile shows the link line with both margins and the owner's
 *      aim;
 *   5. at 375×560 there is no horizontal scroll and the switch is a 44 px
 *      target on top; no console error;
 *   6. the panel's header line says "Owner's radio in use", in the first
 *      view on a phone too (#1093 review F3);
 *   7. cold start on a phone, real taps only (#1093 review F4): Home →
 *      More → Nodes → search → the node → Predicted reach shows the
 *      owner's values; back → Terrain profile → tap the map for B shows
 *      the link line.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1017-m4-station-e2e.js
 * SHOTS_DIR, when set, receives JPEG screenshots of the panel and profile.
 */
'use strict';
const { chromium } = require('playwright');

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
    await page.waitForFunction(() => {
      const c = document.querySelector('canvas.reach-layer');
      return c && c.width > 0 && !document.querySelector('[data-testid="reach-panel"].is-busy')
        && /owner/.test((document.querySelector('[data-testid="reach-power-value"]') || {}).textContent || '')
        || (c && c.width > 0 && document.querySelector('[data-testid="reach-owner"]') && !document.querySelector('[data-testid="reach-panel"].is-busy'));
    }, null, { timeout: 15000 });
    await page.waitForTimeout(150);
  }

  /* read is what the panel and layer show: the starting values, the
   * direction line, the chip counts and the colour 9 km east and west. */
  function read(page) {
    return page.evaluate(() => {
      const t = (id) => { const e = document.querySelector('[data-testid="' + id + '"]'); return e ? e.textContent : null; };
      const c = document.querySelector('canvas.reach-layer');
      const px = (x, y) => Array.from(c.getContext('2d').getImageData(x, y, 1, 1).data).join(',');
      const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
      return {
        power: t('reach-power-value'), gain: t('reach-txgain-value'), loss: t('reach-loss-value'), rx: t('reach-rxgain-value'),
        direction: t('reach-direction'), dirHidden: document.querySelector('[data-testid="reach-direction"]').hidden,
        good: t('reach-nir-count-good'), marginal: t('reach-nir-count-marginal'), all: t('reach-nir-count-all'),
        // 9.5 km at 20 km radius: 45 px from the centre of the 200 px disk.
        east: px(145, 100), west: px(55, 100), toggle: document.querySelector('[data-testid="reach-owner-toggle"]').checked,
        colours: { good: css('--reach-good'), marginal: css('--reach-marginal') },
        centre: t('reach-centre'), centreInView: (() => {
          const r = document.querySelector('[data-testid="reach-centre"]').getBoundingClientRect();
          return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth;
        })(),
      };
    });
  }

  for (const v of [{ name: 'desktop', viewport: { width: 1280, height: 860 } }, { name: '375x560 touch', viewport: { width: 375, height: 560 }, touch: true }]) {
    const { ctx, page, rec } = await newCtx(v);
    await step(v.name + ': the panel starts from the owner\'s values and the yagi colours east better than west', async () => {
      await openReach(page);
      const s = await read(page);
      assert(s.power === '30.5 dBm (owner)' && s.gain === '8 dBi (owner)' && s.loss === '1.5 dB (owner)' && s.rx === '3 dBi', JSON.stringify(s));
      assert(/points 90° with a 60° beam \(assumed/.test(s.direction) && !s.dirHidden, s.direction);
      assert(s.good === '1' && s.all === '1', 'chips ' + JSON.stringify(s));
      // East: good (opaque); west: 20 dB down, below 0 dB, uncoloured.
      assert(/,255$/.test(s.east) && /,0$/.test(s.west), 'east ' + s.east + ' west ' + s.west);
      assert(s.toggle === true, 'switch off');
      assert(/ · Owner's radio in use$/.test(s.centre) && s.centreInView, 'header line ' + JSON.stringify([s.centre, s.centreInView]));
      if (SHOTS) await page.screenshot({ path: SHOTS + '/m4-reach-' + v.viewport.width + '.jpg', type: 'jpeg', quality: 60 });
    });
    await step(v.name + ': turning the owner\'s values off returns the operator\'s, with no request, and is remembered', async () => {
      const before = rec.api.length;
      if (v.touch) await page.tap('[data-testid="reach-owner-toggle"]'); else await page.click('[data-testid="reach-owner-toggle"]');
      await page.waitForTimeout(200);
      const s = await read(page);
      assert(s.power === '22 dBm' && s.gain === '3 dBi' && s.loss === '0 dB', JSON.stringify(s));
      assert(s.dirHidden, 'direction still shown');
      assert(!/Owner/.test(s.centre), 'header line still says owner: ' + s.centre);
      assert(s.marginal === '2' && s.all === '2', 'chips ' + JSON.stringify(s));
      assert(s.east === s.west && /,255$/.test(s.west), 'omni: east ' + s.east + ' west ' + s.west);
      assert(rec.api.length === before, 'requests: ' + rec.api.slice(before).join(' '));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openReach(page);
      const r = await read(page);
      assert(r.toggle === false && r.power === '22 dBm', 'not remembered: ' + JSON.stringify(r));
      // back on for the next viewport's context (separate storage anyway)
    });
    await step(v.name + ': no horizontal scroll; the switch is a 44 px target on top', async () => {
      const m = await page.evaluate(() => {
        const row = document.querySelector('.reach-owner-toggle');
        row.scrollIntoView({ block: 'center' });
        const r = row.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + 10, r.top + r.height / 2);
        return { h: r.height, onTop: !!(hit && row.contains(hit)), sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
      });
      assert(m.h >= 44, 'switch row ' + m.h + ' px');
      assert(m.onTop, 'switch covered');
      assert(m.sw <= m.cw, 'horizontal scroll ' + m.sw + ' > ' + m.cw);
    });
    await step(v.name + ': the profile shows the link line with both margins and the owner\'s aim', async () => {
      await page.goto(`${BASE}/#/map?profile=${P}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="tp-link"]:not([hidden])', { timeout: 20000 });
      const txt = await page.textContent('[data-testid="tp-link"]');
      assert(txt === LINK_LINE, txt);
      const sw = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(sw <= 0, 'horizontal scroll ' + sw);
      if (SHOTS) {
        await page.evaluate(() => document.querySelector('[data-testid="tp-link"]').scrollIntoView({ block: 'center' }));
        await page.screenshot({ path: SHOTS + '/m4-profile-' + v.viewport.width + '.jpg', type: 'jpeg', quality: 60 });
      }
    });
    await step(v.name + ': no console error', async () => {
      assert(rec.consoleErrors.length === 0, rec.consoleErrors.join('\n'));
    });
    await ctx.close();
  }

  /* Cold start on a phone, real taps only (#1093 review F4): no deep link,
   * no state set beforehand, nothing scrolled by script. */
  {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true });
    await step('375x560 cold start: Home → More → Nodes → the node → Predicted reach shows the owner\'s values', async () => {
      await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { state: 'visible', timeout: 20000 });
      await page.tap('[data-bottom-nav-tab="more"]');
      await page.waitForSelector('[data-bottom-nav-more-route="nodes"]', { state: 'visible' });
      await page.tap('[data-bottom-nav-more-route="nodes"]');
      await page.waitForSelector('#nodeSearch', { state: 'visible', timeout: 20000 });
      await page.tap('#nodeSearch');
      await page.keyboard.type(PK_NAME.slice(0, 6));
      await page.waitForSelector(`tr[data-key="${PK}"]`, { state: 'visible', timeout: 20000 });
      await page.tap(`tr[data-key="${PK}"]`);
      await page.waitForSelector('[data-testid="node-predicted-reach"]', { state: 'visible', timeout: 20000 });
      await page.tap('[data-testid="node-predicted-reach"]');
      await page.waitForSelector('[data-testid="reach-panel"]:not([hidden])', { timeout: 20000 });
      await page.waitForFunction(() => /\(owner\)/.test((document.querySelector('[data-testid="reach-power-value"]') || {}).textContent || '')
        && !document.querySelector('[data-testid="reach-panel"].is-busy'), null, { timeout: 15000 });
      const s = await read(page);
      assert(s.power === '30.5 dBm (owner)' && s.gain === '8 dBi (owner)' && s.loss === '1.5 dB (owner)', JSON.stringify(s));
      assert(/ · Owner's radio in use$/.test(s.centre) && s.centreInView, 'header line ' + JSON.stringify([s.centre, s.centreInView]));
      // The note ends the header line: its last line is on top, not under a control.
      const onTop = await page.evaluate(() => {
        const e = document.querySelector('[data-testid="reach-centre"]'), r = e.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + 10, r.bottom - 4);
        return !!(hit && e.contains(hit));
      });
      assert(onTop, 'the header line is covered');
      assert(/,255$/.test(s.east) && /,0$/.test(s.west), 'east ' + s.east + ' west ' + s.west);
      if (SHOTS) await page.screenshot({ path: SHOTS + '/m4-cold-reach-375.jpg', type: 'jpeg', quality: 60 });
    });
    await step('375x560 cold start: back → Terrain profile → tap B on the map shows the link line', async () => {
      await page.goBack({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="node-terrain-profile"]', { state: 'visible', timeout: 20000 });
      await page.tap('[data-testid="node-terrain-profile"]');
      await page.waitForSelector('#leaflet-map', { state: 'visible', timeout: 20000 });
      await page.waitForTimeout(800); // the map settles on A
      const box = await page.evaluate(() => {
        const r = document.getElementById('leaflet-map').getBoundingClientRect();
        // Open map: clear of the header above and the tool bar and sheet below.
        return { x: r.left + r.width * 0.75, y: r.top + Math.min(r.height * 0.3, 140) };
      });
      const asked = () => rec.api.filter(u => new URL(u).pathname === PROFILE_PATH).map(u => new URL(u).searchParams);
      const before = asked().length;
      let shown = false;
      for (let i = 0; i < 3 && !shown; i++) { // a first tap may land on a marker; a second picks B
        await page.touchscreen.tap(box.x - 30 * i, box.y + 20 * i);
        shown = await page.waitForSelector('[data-testid="tp-link"]:not([hidden])', { timeout: 6000 }).then(() => true, () => false);
      }
      assert(shown, 'no link line after tapping B');
      // Picking B asked once, for this node as A (a tap on a marker asks nothing).
      const q = asked().slice(before);
      assert(q.length === 1 && q[0].get('a') === PK && !!q[0].get('b'), 'profile requests: ' + q.map(x => x.toString()).join(' | '));
      assert(await page.textContent('[data-testid="tp-link"]') === LINK_LINE, await page.textContent('[data-testid="tp-link"]'));
      const sw = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert(sw <= 0, 'horizontal scroll ' + sw);
      if (SHOTS) await page.screenshot({ path: SHOTS + '/m4-cold-profile-375.jpg', type: 'jpeg', quality: 60 });
    });
    await step('375x560 cold start: no console error', async () => {
      assert(rec.consoleErrors.length === 0, rec.consoleErrors.join('\n'));
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
