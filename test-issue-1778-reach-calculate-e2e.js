/**
 * E2E (#1778): the Predicted reach panel calculates a change of antenna
 * height, receiver height, radius or model only on Calculate or Enter, in
 * a real browser.
 *
 * Set up as test-issue-941-predicted-reach-e2e.js: /api/config/client gets
 * the `coverage` block cmd/server sends, and /api/terrain/coverage and its
 * raster are a stub in the server's shape. Every request to the coverage
 * endpoint is counted on the wire (Playwright's route sees each one).
 *
 * Asserts:
 *   1. 1280×800, light and dark: "12" typed slowly into the antenna height
 *      (800 ms a key, past the old 500 ms debounce) and the receiver
 *      height, radius and model changed: 0 requests; the old layer stays,
 *      "Settings changed, not calculated yet." beside the button; Calculate
 *      sends exactly 1 with all four values; the share link held the new
 *      values at once, and opening it calculates with them;
 *   2. keyboard: Enter in a number field calculates with no reload and no
 *      submit; Tab to the button and Space calculates, and focus stays on
 *      the button;
 *   3. while it runs: "Calculating…", a second click and Enter start
 *      nothing; a change made meanwhile keeps the mark when the answer
 *      comes, and the result is labelled with the values it was made with;
 *   4. 429 with Retry-After: 3 counts down in the button (3, 2, 1 s) and
 *      then makes it active, with no request by itself and no write to the
 *      live status region meanwhile;
 *   5. an empty field: the button is off and the note names the field;
 *   6. the link budget slider stays instant: no request, no mark;
 *   7. 375×560 light and dark, and 360×640, touch, from a cold #/map with
 *      real taps: typing sends nothing, the note is beside the button and
 *      both are in view at once, the button is a 44 px target, and a tap
 *      on it sends 1 request; no horizontal scroll;
 *   8. no console error, and no request leaves localhost.
 *
 * SHOTS_DIR, when set, receives small JPEG screenshots.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1778-reach-calculate-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { openReachAdvanced } = require('./tests/reach-advanced');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SHOTS_DIR || '';
const COVERAGE_PATH = '/api/terrain/coverage';
const RASTER_PATH = '/api/terrain/coverage/raster';
const NOT_CALCULATED = 'Settings changed, not calculated yet.';

const RADIO = { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -130 };
const COVERAGE_BLOCK = {
  enabled: true, maxRadiusKm: 40, radiusKm: 20, resolutionM: 30, rxHeightM: 2,
  pointAntenna: { m: 2, source: 'point-default' }, radio: RADIO, dhm: true, environmentLossDb: 0,
  model: 'delta', models: ['bullington', 'delta'],
};
const AARHUS = { lat: 56.1629, lon: 10.2039 };
const LINK = `#/map?reach=${AARHUS.lat},${AARHUS.lon}&rkm=20`;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function mercY(lat) { return Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)); }
function latOfMercY(y) { return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI; }

/* rasterFor is a small loss raster around c out to radiusKm, Web Mercator
 * aligned: free-space-like loss growing with distance. */
function rasterFor(c, radiusKm) {
  const W = 200, H = 200;
  const dLat = radiusKm / 111.2 * 1.05, dLon = dLat / Math.cos(c.lat * Math.PI / 180);
  const s = c.lat - dLat, n = c.lat + dLat, w = c.lon - dLon, e = c.lon + dLon;
  const y0 = mercY(n), y1 = mercY(s);
  const bytes = Buffer.alloc(W * H);
  for (let row = 0; row < H; row++) {
    const lat = latOfMercY(y0 + (y1 - y0) * (row + 0.5) / H);
    for (let col = 0; col < W; col++) {
      const lon = w + (e - w) * (col + 0.5) / W;
      const dy = (lat - c.lat) * 111.2, dx = (lon - c.lon) * 111.2 * Math.cos(c.lat * Math.PI / 180);
      const d = Math.hypot(dx, dy);
      bytes[row * W + col] = d <= radiusKm ? Math.max(0, Math.min(254, Math.round((116 + 20 * Math.log10(Math.max(d, 0.05)) - 60) / 0.5))) : 255;
    }
  }
  return { bytes, W, H, bounds: [[s, w], [n, e]] };
}

/* gate holds coverage answers until released. */
function gate() {
  let open = true, waiters = [];
  return {
    close() { open = false; },
    release() { open = true; waiters.splice(0).forEach(fn => fn()); },
    wait() { return open ? Promise.resolve() : new Promise(r => waiters.push(r)); },
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1778 Predicted reach: Calculate against ${BASE} ===\n`);

  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1280, height: 800 },
      hasTouch: !!o.touch, isMobile: !!o.touch,
    });
    const rec = { consoleErrors: [], all: [], coverage: [], raster: 0 };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.coverage = COVERAGE_BLOCK;
      await route.fulfill({ response, json: config });
    });
    const rasters = new Map();
    await ctx.route(url => new URL(url).pathname === COVERAGE_PATH, async (route) => {
      const u = new URL(route.request().url());
      rec.coverage.push(u.search);
      const n = rec.coverage.length;
      if (o.gate) await o.gate.wait();
      if (o.refuseFrom && n >= o.refuseFrom) {
        await route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"rate limited"}', headers: { 'Retry-After': '3' } });
        return;
      }
      const at = u.searchParams.get('at').split(',').map(Number);
      const c = { lat: at[0], lon: at[1] };
      const r = Number(u.searchParams.get('r') || COVERAGE_BLOCK.radiusKm);
      const key = (n.toString(16) + 'a'.repeat(32)).slice(0, 32);
      const ras = rasterFor(c, r);
      rasters.set(key, ras.bytes);
      const ha = u.searchParams.get('ha');
      const body = {
        key, center: { lat: c.lat, lon: c.lon, kind: 'point', groundM: 34.2 },
        params: { radiusKm: r, resolutionM: 30, txHeightM: ha ? Number(ha) : 2, txHeightSource: ha ? 'request' : 'point-default', txAssumed: !ha,
          rxHeightM: Number(u.searchParams.get('hr') || 2), rxHeightSource: 'default', freqMHz: 869.618, freqSource: 'firmware', k: 4 / 3,
          kSource: 'default', model: u.searchParams.get('model') === 'bullington' ? 'bullington-p526-v1' : 'delta-bullington-p526-v1' },
        raster: { url: RASTER_PATH + '?key=' + key, width: ras.W, height: ras.H, bounds: ras.bounds, encoding: 'loss-u8',
          lossBaseDb: 60, lossStepDb: 0.5, noData: 255, coveredPct: 100, bytes: ras.bytes.length },
        sources: [{ id: 'dhm-dtm', resolutionM: 30, model: 'dtm' }],
      };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await ctx.route(url => new URL(url).pathname === RASTER_PATH, async (route) => {
      rec.raster++;
      const bytes = rasters.get(new URL(route.request().url()).searchParams.get('key'));
      if (!bytes) { await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }); return; }
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: bytes });
    });
    // Every third-party request is stubbed; nothing may reach a real network.
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64') });
    });
    await ctx.addInitScript(({ theme }) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-map-clustering', 'false');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme || 'light' });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', e => rec.consoleErrors.push(String(e)));
    page.on('request', r => rec.all.push(r.url()));
    return { ctx, page, rec };
  }

  async function waitIdle(page) {
    await page.waitForSelector('[data-testid="reach-panel"]:not([hidden])', { timeout: 20000 });
    await page.waitForFunction(() => {
      const c = document.querySelector('canvas.reach-layer');
      return c && c.width > 0 && c.isConnected && !document.querySelector('[data-testid="reach-panel"].is-busy');
    }, null, { timeout: 15000 });
    await page.waitForTimeout(150);
  }

  /* calcState is the button and its note as the viewer sees them. */
  function calcState(page) {
    return page.evaluate(() => {
      const b = document.querySelector('[data-testid="reach-calculate"]');
      const n = document.querySelector('[data-testid="reach-calc-note"]');
      return { text: b.textContent, active: b.getAttribute('aria-disabled') !== 'true', note: n.hidden ? '' : n.textContent };
    });
  }

  function noNetwork(rec) {
    const bad = rec.all.filter(u => !/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/i.test(u) && !u.startsWith('data:') && !u.startsWith('blob:'));
    const real = bad.filter(u => /dataforsyningen|amazonaws|copernicus/i.test(u));
    assert(real.length === 0, 'a request reached a real upstream: ' + real.join(', '));
    const errs = rec.consoleErrors.filter(e => !/Failed to load resource/.test(e));
    assert(errs.length === 0, 'console errors: ' + errs.join(' | '));
  }

  async function shot(page, name, el) {
    if (!SHOTS) return;
    const target = el ? await page.$(el) : page;
    await target.screenshot({ path: path.join(SHOTS, name), type: 'jpeg', quality: 60 });
  }

  /* replace selects a number field's text by keyboard and types v. */
  async function replace(page, testid, v, delay) {
    await page.click(`[data-testid="${testid}"]`);
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await page.locator(`[data-testid="${testid}"]`).pressSequentially(String(v), { delay: delay || 0 });
  }

  // ── 1: desktop, light and dark ──────────────────────────────────────────
  let shared = null;
  for (const theme of ['light', 'dark']) {
    await step(`${theme} 1280×800: "12" typed slowly, three fields and the model send 0 requests; Calculate sends 1 with all four`, async () => {
      const { ctx, page, rec } = await newCtx({ theme });
      try {
        await page.goto(BASE + '/' + LINK, { waitUntil: 'domcontentloaded' });
        await waitIdle(page);
        assert(rec.coverage.length === 1, 'opening the link: ' + rec.coverage.length + ' requests');
        await replace(page, 'reach-tx', '12', 800);
        await openReachAdvanced(page); // #1833: the receiver height and the model
        await replace(page, 'reach-rx', '5');
        await replace(page, 'reach-radius', '8');
        await page.selectOption('[data-testid="reach-model-select"]', 'bullington');
        await page.waitForTimeout(700);
        assert(rec.coverage.length === 1, 'a change asked the server: ' + rec.coverage.slice(1).join(' '));
        let s = await calcState(page);
        assert(s.text === 'Calculate' && s.active && s.note === NOT_CALCULATED, 'after the changes ' + JSON.stringify(s));
        assert(await page.evaluate(() => !!document.querySelector('canvas.reach-layer') && document.querySelector('canvas.reach-layer').isConnected),
          'the old result left the map');
        // The share link already holds the new values.
        const hash = await page.evaluate(() => location.hash);
        const hp = new URLSearchParams(hash.split('?')[1]);
        assert(hp.get('rtx') === '12' && hp.get('rrx') === '5' && hp.get('rkm') === '8' && hp.get('rmodel') === 'bullington', 'hash ' + hash);
        shared = hash;
        await shot(page, `1778-not-calculated-${theme}-1280.jpg`, '[data-testid="reach-panel"]');
        await page.click('[data-testid="reach-calculate"]');
        await waitIdle(page);
        assert(rec.coverage.length === 2, 'Calculate: ' + rec.coverage.length + ' requests');
        const q = new URLSearchParams(rec.coverage[1]);
        assert(q.get('ha') === '12' && q.get('hr') === '5' && q.get('r') === '8' && q.get('model') === 'bullington', 'request ' + rec.coverage[1]);
        s = await calcState(page);
        assert(s.text === 'Calculate' && !s.active && s.note === '', 'after Calculate ' + JSON.stringify(s));
        assert(/antenna 12 m/.test(await page.textContent('[data-testid="reach-centre"]')), 'centre label');
        const legend = await page.$$eval('[data-testid="reach-panel"] legend', ls => ls.map(l => l.textContent));
        assert(!legend.some(t => /recomput/i.test(t)), 'legend ' + legend);
        noNetwork(rec);
      } finally { await ctx.close(); }
    });
  }

  await step('the share link written before Calculate opens with the new values and calculates them once', async () => {
    assert(shared, 'no link from step 1');
    const { ctx, page, rec } = await newCtx({});
    try {
      await page.goto(BASE + '/' + shared, { waitUntil: 'domcontentloaded' });
      await waitIdle(page);
      assert(rec.coverage.length === 1, 'requests ' + rec.coverage.length);
      const q = new URLSearchParams(rec.coverage[0]);
      assert(q.get('ha') === '12' && q.get('hr') === '5' && q.get('r') === '8' && q.get('model') === 'bullington', 'request ' + rec.coverage[0]);
      const s = await calcState(page);
      assert(!s.active && s.note === '', JSON.stringify(s));
      noNetwork(rec);
    } finally { await ctx.close(); }
  });

  // ── 2: keyboard ─────────────────────────────────────────────────────────
  await step('keyboard: Enter in a field calculates with no reload; Tab to the button and Space calculates, focus stays', async () => {
    const { ctx, page, rec } = await newCtx({ theme: 'dark' });
    try {
      await page.goto(BASE + '/' + LINK, { waitUntil: 'domcontentloaded' });
      await waitIdle(page);
      await page.evaluate(() => { window.__noReload1778 = true; });
      const path0 = await page.evaluate(() => location.pathname);
      await replace(page, 'reach-radius', '15');
      await page.keyboard.press('Enter');
      await waitIdle(page);
      assert(rec.coverage.length === 2 && new URLSearchParams(rec.coverage[1]).get('r') === '15', 'Enter: ' + rec.coverage.join(' '));
      assert(await page.evaluate(() => window.__noReload1778 === true), 'the page reloaded');
      assert(await page.evaluate(() => location.pathname) === path0, 'the address changed path');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400);
      assert(rec.coverage.length === 2, 'Enter with nothing to calculate asked again');
      await replace(page, 'reach-radius', '16');
      await page.keyboard.press('Tab'); // the radius's "i" (#1833)
      await page.keyboard.press('Tab'); // Calculate
      assert(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid')) === 'reach-calculate',
        'Tab did not reach the button');
      await page.keyboard.press('Space');
      await waitIdle(page);
      assert(rec.coverage.length === 3 && new URLSearchParams(rec.coverage[2]).get('r') === '16', 'Space: ' + rec.coverage.join(' '));
      assert(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-testid')) === 'reach-calculate',
        'focus left the button');
      await shot(page, '1778-keyboard-focus-dark-1280.jpg', '[data-testid="reach-panel"]');
      noNetwork(rec);
    } finally { await ctx.close(); }
  });

  // ── 3: while it runs ────────────────────────────────────────────────────
  await step('while it runs: "Calculating…", no second request; a change meanwhile keeps the mark, the result keeps its own label', async () => {
    const g = gate();
    const { ctx, page, rec } = await newCtx({ gate: g });
    try {
      await page.goto(BASE + '/' + LINK, { waitUntil: 'domcontentloaded' });
      await waitIdle(page);
      await replace(page, 'reach-tx', '12');
      g.close();
      await page.click('[data-testid="reach-calculate"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="reach-calculate"]').textContent === 'Calculating…', null, { timeout: 5000 });
      let s = await calcState(page);
      assert(!s.active, 'active while running');
      await replace(page, 'reach-tx', '14');
      await page.keyboard.press('Enter');
      await page.click('[data-testid="reach-calculate"]', { force: true });
      await page.waitForTimeout(400);
      assert(rec.coverage.length === 2, 'a second calculation started: ' + rec.coverage.join(' '));
      g.release();
      await waitIdle(page);
      s = await calcState(page);
      assert(s.text === 'Calculate' && s.active && s.note === NOT_CALCULATED, 'after the answer ' + JSON.stringify(s));
      assert(/antenna 12 m/.test(await page.textContent('[data-testid="reach-centre"]')), 'the result is labelled with a value it was not made with');
      assert(await page.inputValue('[data-testid="reach-tx"]') === '14', 'the field lost the change');
      noNetwork(rec);
    } finally { await ctx.close(); }
  });

  // ── 4: 429 with Retry-After ─────────────────────────────────────────────
  await step('429 with Retry-After: 3 counts down 3, 2, 1 s in the button, then it is active; no retry, the status is written once', async () => {
    const { ctx, page, rec } = await newCtx({ refuseFrom: 2 });
    try {
      await page.goto(BASE + '/' + LINK, { waitUntil: 'domcontentloaded' });
      await waitIdle(page);
      await replace(page, 'reach-tx', '12');
      await page.evaluate(() => {
        const b = document.querySelector('[data-testid="reach-calculate"]');
        const st = document.querySelector('[data-testid="reach-status"]');
        window.__texts1778 = [];
        window.__statusWrites1778 = 0;
        new MutationObserver(() => {
          const t = b.textContent + (b.getAttribute('aria-disabled') === 'true' ? '' : ' (active)');
          if (window.__texts1778[window.__texts1778.length - 1] !== t) window.__texts1778.push(t);
        }).observe(b, { childList: true, characterData: true, subtree: true, attributes: true });
        new MutationObserver((m) => { window.__statusWrites1778 += m.length; }).observe(st, { childList: true, characterData: true, subtree: true });
      });
      await page.click('[data-testid="reach-calculate"]');
      await page.waitForSelector('[data-testid="reach-status"].is-error', { timeout: 10000 });
      const status = await page.textContent('[data-testid="reach-status"]');
      assert(/Too many new predictions.*3 s/.test(status), 'status ' + status);
      const writes0 = await page.evaluate(() => window.__statusWrites1778);
      await page.waitForFunction(() => /^Calculate \(active\)$/.test(window.__texts1778[window.__texts1778.length - 1] || ''), null, { timeout: 6000 });
      const texts = await page.evaluate(() => window.__texts1778);
      const tail = texts.slice(texts.indexOf('Calculate in 3 s'));
      assert(tail.join('|') === 'Calculate in 3 s|Calculate in 2 s|Calculate in 1 s|Calculate (active)', 'button ' + texts.join('|'));
      assert(await page.evaluate(() => window.__statusWrites1778) === writes0, 'the live status was written during the countdown');
      assert(await page.textContent('[data-testid="reach-status"]') === status, 'status changed');
      await page.waitForTimeout(1200);
      assert(rec.coverage.length === 2, 'retried by itself: ' + rec.coverage.length);
      await shot(page, '1778-after-429-light-1280.jpg', '[data-testid="reach-panel"]');
      noNetwork(rec);
    } finally { await ctx.close(); }
  });

  // ── 5, 6: an empty field; the budget stays instant ──────────────────────
  await step('an empty field turns the button off and the note names it; the power slider stays instant with no mark', async () => {
    const { ctx, page, rec } = await newCtx({});
    try {
      await page.goto(BASE + '/' + LINK, { waitUntil: 'domcontentloaded' });
      await waitIdle(page);
      await openReachAdvanced(page); // #1833: the power slider
      await page.click('[data-testid="reach-power"]'); // the middle of the track
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(600);
      let s = await calcState(page);
      assert(rec.coverage.length === 1 && !s.active && s.note === '', 'the budget asked or marked: ' + JSON.stringify(s));
      await replace(page, 'reach-tx', '9');
      await page.click('[data-testid="reach-radius"]');
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
      s = await calcState(page);
      assert(!s.active && /^Radius: enter a number from 1 to 40 km\.$/.test(s.note), 'empty radius ' + JSON.stringify(s));
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400);
      assert(rec.coverage.length === 1, 'an empty field was sent');
      noNetwork(rec);
    } finally { await ctx.close(); }
  });

  // ── 7: phones, touch, cold #/map, real taps ─────────────────────────────
  for (const v of [{ w: 375, h: 560, theme: 'light' }, { w: 375, h: 560, theme: 'dark' }, { w: 360, h: 640, theme: 'light' }]) {
    await step(`${v.theme} ${v.w}×${v.h} touch, cold #/map: typing sends nothing, note and button in view together, a 44 px tap sends 1`, async () => {
      const { ctx, page, rec } = await newCtx({ viewport: { width: v.w, height: v.h }, touch: true, theme: v.theme });
      try {
        await page.goto(`${BASE}/#/map?lat=${AARHUS.lat}&lon=${AARHUS.lon}&zoom=10`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
        await page.locator('[data-testid="map-reach-toggle"]').tap();
        const m = await page.locator('#leaflet-map').boundingBox();
        await page.touchscreen.tap(m.x + m.width / 2, m.y + 60);
        await waitIdle(page);
        assert(rec.coverage.length === 1, 'the tap: ' + rec.coverage.length);
        await page.locator('[data-testid="reach-tx"]').scrollIntoViewIfNeeded();
        await page.locator('[data-testid="reach-tx"]').tap();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Backspace');
        await page.keyboard.type('12', { delay: 700 });
        await page.waitForTimeout(600);
        assert(rec.coverage.length === 1, 'typing asked the server: ' + rec.coverage.slice(1).join(' '));
        // Beside the field, before any scroll: the heading above it says so.
        const lg = await page.evaluate(() => {
          const e = document.querySelector('[data-testid="reach-tx"]').closest('fieldset').querySelector('legend'), r = e.getBoundingClientRect();
          return { text: e.textContent, inView: r.top >= document.querySelector('.reach-head').getBoundingClientRect().bottom - 1 && r.bottom <= window.innerHeight };
        });
        assert(lg.text === 'Geometry (not calculated yet)' && lg.inView, 'the heading by the field ' + JSON.stringify(lg));
        // Down to the button, as a swipe would: the note is beside it.
        await page.locator('[data-testid="reach-calculate"]').scrollIntoViewIfNeeded();
        const g = await page.evaluate(() => {
          const p = document.querySelector('[data-testid="reach-panel"]').getBoundingClientRect();
          const head = document.querySelector('.reach-head').getBoundingClientRect();
          const out = {};
          for (const id of ['reach-calculate', 'reach-calc-note']) {
            const e = document.querySelector(`[data-testid="${id}"]`), r = e.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            out[id] = { w: r.width, h: r.height, inView: r.top >= Math.max(p.top, head.bottom) - 1 && r.bottom <= p.bottom + 1
              && r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight, onTop: !!top && (top === e || e.contains(top)),
              text: e.textContent };
          }
          out.scroll = { sw: document.documentElement.scrollWidth, iw: window.innerWidth };
          return out;
        });
        const b = g['reach-calculate'], n = g['reach-calc-note'];
        assert(n.text === NOT_CALCULATED, 'note ' + n.text);
        assert(b.inView && b.onTop && n.inView && n.onTop, 'button and note not in view together ' + JSON.stringify(g));
        assert(b.h >= 44 && b.w >= 44, 'touch target ' + JSON.stringify(b));
        assert(g.scroll.sw <= g.scroll.iw, 'horizontal scroll ' + JSON.stringify(g.scroll));
        await shot(page, `1778-phone-${v.theme}-${v.w}x${v.h}.jpg`);
        await page.locator('[data-testid="reach-calculate"]').tap();
        await waitIdle(page);
        assert(rec.coverage.length === 2 && new URLSearchParams(rec.coverage[1]).get('ha') === '12', 'the tap on Calculate: ' + rec.coverage.join(' '));
        const s = await calcState(page);
        assert(!s.active && s.note === '', 'after the tap ' + JSON.stringify(s));
        noNetwork(rec);
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
