/**
 * E2E (#1833): the simple Predicted reach panel, in a real browser.
 *
 * As in test-issue-962-reach-env-loss-e2e.js, the reach is switched on by
 * intercepting /api/config/client (the `coverage` block cmd/server sends),
 * and /api/terrain/coverage and its raster are a stub in the server's
 * shape; every coverage request is counted. Nothing reaches a real network.
 *
 * Asserts, at 1280x800 (mouse and keyboard) and at 375x560 (touch, real
 * taps), each in light and dark:
 *   1. at the start the antenna height, the radius and Calculate are in
 *      view, the advanced fields are not, and Advanced is closed with the
 *      summary "Advanced" and a 44 px target;
 *   2. Advanced opens and closes (tap or click, and Enter on the summary
 *      on desktop); every field has an "i", a 44 px target, that shows its
 *      text and hides it again by tap or click and by keyboard (Enter and
 *      Space), with aria-expanded following;
 *   3. a slider move counts "Advanced · 1 changed", Reset advanced
 *      settings returns the value and the count, the Environment loss
 *      Reset still works; none of it, nor opening, closing or the "i",
 *      sends a request to /api/terrain/coverage;
 *   4. an old link with rsens=-130: Advanced closed, "Advanced · 1
 *      changed", the slider at -130 once opened;
 *   4b. after a link's receiver height (rrx=5), the reset shows the
 *      default 2 m, marks "not calculated yet" and sends nothing;
 *      Calculate then asks without hr;
 *   5. a node with the owner's values: the toggle in view with Advanced
 *      closed, the owner's values count as no change, the reset returns to
 *      them;
 *   6. nothing scrolls sideways (page and panel), no console error.
 *
 * SHOTS_DIR, when set, receives JPEG screenshots of the panel at 375 px
 * (closed, open with a help text).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1833-reach-simple-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { openReachAdvanced } = require('./tests/reach-advanced');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SHOTS_DIR || '';
const COVERAGE_PATH = '/api/terrain/coverage';
const RASTER_PATH = '/api/terrain/coverage/raster';

const RADIO = { txPowerDbm: 22, antennaGainDbi: 3, rxGainDbi: 3, lossDb: 0, sensitivityDbm: -125 };
const COVERAGE = {
  enabled: true, maxRadiusKm: 40, radiusKm: 20, resolutionM: 30, rxHeightM: 2,
  pointAntenna: { m: 2, source: 'point-default' }, radio: RADIO, dhm: false, environmentLossDb: 25,
  model: 'delta', models: ['bullington', 'delta'],
};
const STATION = { txPowerDbm: 27, antennaGainDbi: 6, lossDb: 1 };
const AT = '56.1629,10.2039';
const FIELDS = ['reach-tx', 'reach-radius', 'reach-rx', 'reach-model-select', 'reach-power', 'reach-txgain', 'reach-rxgain',
  'reach-loss', 'reach-sens', 'reach-env'];
const ADVANCED = FIELDS.slice(2);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function mercY(lat) { return Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)); }
function latOfMercY(y) { return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI; }
function rasterFor(c, radiusKm) {
  const W = 120, H = 120;
  const dLat = radiusKm / 111.2 * 1.05, dLon = dLat / Math.cos(c.lat * Math.PI / 180);
  const s = c.lat - dLat, n = c.lat + dLat, w = c.lon - dLon, e = c.lon + dLon;
  const y0 = mercY(n), y1 = mercY(s);
  const bytes = Buffer.alloc(W * H);
  for (let row = 0; row < H; row++) {
    const lat = latOfMercY(y0 + (y1 - y0) * (row + 0.5) / H);
    for (let col = 0; col < W; col++) {
      const lon = w + (e - w) * (col + 0.5) / W;
      const d = Math.hypot((lat - c.lat) * 111.2, (lon - c.lon) * 111.2 * Math.cos(c.lat * Math.PI / 180));
      bytes[row * W + col] = d <= radiusKm ? Math.max(0, Math.min(254, Math.round((116 + 20 * Math.log10(Math.max(d, 0.05)) - 60) / 0.5))) : 255;
    }
  }
  return { bytes, W, H, bounds: [[s, w], [n, e]] };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1833 simple Predicted reach panel against ${BASE} ===\n`);

  async function newCtx(o) {
    const ctx = await browser.newContext({
      viewport: o.phone ? { width: 375, height: 560 } : { width: 1280, height: 800 },
      hasTouch: !!o.phone, isMobile: !!o.phone,
    });
    const rec = { consoleErrors: [], coverage: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.coverage = COVERAGE;
      await route.fulfill({ response, json: config });
    });
    const rasters = new Map();
    await ctx.route(url => new URL(url).pathname === COVERAGE_PATH, async (route) => {
      const u = new URL(route.request().url());
      rec.coverage.push(u.search);
      const at = u.searchParams.get('at').split(',').map(Number);
      const c = { lat: at[0], lon: at[1] };
      const r = Number(u.searchParams.get('r') || 20);
      const key = (rec.coverage.length.toString(16) + 'c'.repeat(32)).slice(0, 32);
      const ras = rasterFor(c, r);
      rasters.set(key, ras.bytes);
      const body = {
        key, center: { lat: c.lat, lon: c.lon, kind: 'point', groundM: 34.2 },
        params: { radiusKm: r, resolutionM: 30, txHeightM: 2, txHeightSource: 'point-default', txAssumed: true,
          rxHeightM: Number(u.searchParams.get('hr') || 2), rxHeightSource: 'default', freqMHz: 869.618, freqSource: 'firmware',
          k: 4 / 3, kSource: 'default', model: 'delta-bullington-p526-v1' },
        raster: { url: RASTER_PATH + '?key=' + key, width: ras.W, height: ras.H, bounds: ras.bounds, encoding: 'loss-u8',
          lossBaseDb: 60, lossStepDb: 0.5, noData: 255, coveredPct: 100, bytes: ras.bytes.length },
        sources: [{ id: 'dhm-dtm', resolutionM: 30, model: 'dtm' }],
        reach: { roles: ['repeater', 'room'], budgetDb: 158, counts: { good: 0, marginal: 0, weak: 0, none: 0 }, nodes: [], omitted: 0, noTerrain: 0 },
      };
      if (o.station) body.station = STATION;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await ctx.route(url => new URL(url).pathname === RASTER_PATH, async (route) => {
      const bytes = rasters.get(new URL(route.request().url()).searchParams.get('key'));
      if (!bytes) { await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }); return; }
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: bytes });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64') });
    });
    await ctx.addInitScript(({ theme }) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', e => rec.consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }

  async function openLink(page, extra) {
    await page.goto(`${BASE}/#/map?reach=${AT}${extra || ''}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="reach-panel"]:not([hidden])', { timeout: 20000 });
    await page.waitForFunction(() => {
      const c = document.querySelector('canvas.reach-layer');
      return c && c.width > 0 && !document.querySelector('[data-testid="reach-panel"].is-busy');
    }, null, { timeout: 15000 });
    await page.waitForTimeout(200);
  }

  /* shown: which fields have a box (are rendered), the summary and the
   * open state, and sideways overflow of page and panel. */
  function look(page) {
    return page.evaluate((ids) => {
      const q = (id) => document.querySelector('[data-testid="' + id + '"]');
      const vis = {};
      // checkVisibility: a closed <details> still lays out its content.
      ids.forEach((id) => { const e = q(id); vis[id] = !!e && e.checkVisibility() && e.getBoundingClientRect().height > 0; });
      const panel = q('reach-panel');
      return {
        vis, open: q('reach-advanced').open, summary: q('reach-advanced-summary').textContent,
        resetDisabled: q('reach-advanced-reset').disabled,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1 || panel.scrollWidth > panel.clientWidth + 1,
        hash: location.hash,
      };
    }, FIELDS.concat(['reach-calculate', 'reach-owner', 'reach-budget']));
  }

  function box(page, sel) {
    return page.evaluate((s) => {
      const e = document.querySelector(s);
      e.scrollIntoView({ block: 'center' });
      const r = e.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { w: r.width, h: r.height, onTop: !!top && (top === e || e.contains(top)) };
    }, sel);
  }

  /* toggleSummary opens or closes Advanced as the viewer would. */
  async function toggleSummary(page, phone) {
    const sel = '[data-testid="reach-advanced-summary"]';
    if (phone) await tapWhenSettled(page, sel);
    else await page.click(sel);
    await page.waitForTimeout(150);
  }

  async function shot(page, name) {
    if (!SHOTS) return;
    await page.locator('[data-testid="reach-panel"]').screenshot({ path: path.join(SHOTS, name), type: 'jpeg', quality: 70 });
  }

  for (const phone of [false, true]) {
    for (const theme of ['light', 'dark']) {
      const where = (phone ? '375x560 touch' : '1280x800') + ' ' + theme;

      await step(`${where}: simple first; Advanced opens and closes; every "i" by ${phone ? 'tap' : 'click'} and keyboard; no request`, async () => {
        const { ctx, page, rec } = await newCtx({ phone, theme });
        try {
          await openLink(page);
          const cov = rec.coverage.length;
          let s = await look(page);
          assert(s.vis['reach-tx'] && s.vis['reach-radius'] && s.vis['reach-calculate'], 'simple fields not shown ' + JSON.stringify(s.vis));
          ADVANCED.concat(['reach-budget']).forEach(id => assert(!s.vis[id], id + ' shown at the start'));
          assert(s.open === false && s.summary === 'Advanced' && s.resetDisabled, JSON.stringify(s));
          assert(!s.sideways, 'sideways scroll at the start');
          for (const id of ['reach-tx', 'reach-radius', 'reach-calculate']) {
            const b = await box(page, '[data-testid="' + id + '"]');
            assert(b.onTop, id + ' covered ' + JSON.stringify(b));
          }
          const sb = await box(page, '[data-testid="reach-advanced-summary"]');
          assert(sb.h >= 44 && sb.onTop, 'summary target ' + JSON.stringify(sb));
          if (phone && theme === 'light') await shot(page, '1833-after-375-closed.jpg');

          await toggleSummary(page, phone);
          s = await look(page);
          assert(s.open, 'did not open');
          ADVANCED.concat(['reach-budget']).forEach(id => assert(s.vis[id], id + ' not shown when open'));
          assert(!s.sideways, 'sideways scroll when open');
          await toggleSummary(page, phone);
          s = await look(page);
          assert(!s.open && !s.vis['reach-power'], 'did not close');
          if (!phone) {
            await page.focus('[data-testid="reach-advanced-summary"]');
            await page.keyboard.press('Enter');
            await page.waitForTimeout(100);
            assert((await look(page)).open, 'Enter on the summary did not open');
          } else {
            await openReachAdvanced(page, { tap: true });
          }

          for (const id of FIELDS) {
            const btn = `[data-testid="${id}-help"]`, text = `[data-testid="${id}-help-text"]`;
            const b = await box(page, btn);
            assert(b.w >= 44 && b.h >= 44 && b.onTop, id + ' "i" target ' + JSON.stringify(b));
            assert(!(await page.isVisible(text)), id + ' text shown at the start');
            if (phone) await tapWhenSettled(page, btn); else await page.click(btn);
            assert(await page.isVisible(text), id + ' text not shown after a ' + (phone ? 'tap' : 'click'));
            assert(await page.getAttribute(btn, 'aria-expanded') === 'true', id + ' aria-expanded');
            const t = (await page.textContent(text)).trim();
            assert(t.length > 10 && !/</.test(t), id + ' text ' + t);
            if (phone) await tapWhenSettled(page, btn); else await page.click(btn);
            assert(!(await page.isVisible(text)), id + ' text kept after a second ' + (phone ? 'tap' : 'click'));
            await page.focus(btn);
            await page.keyboard.press('Enter');
            assert(await page.isVisible(text), id + ' Enter did not show the text');
            await page.keyboard.press('Space');
            assert(!(await page.isVisible(text)) && await page.getAttribute(btn, 'aria-expanded') === 'false', id + ' Space did not hide it');
          }
          if (phone && theme === 'light') {
            await page.click('[data-testid="reach-sens-help"]');
            await page.evaluate(() => document.querySelector('[data-testid="reach-sens"]').scrollIntoView({ block: 'center' }));
            await shot(page, '1833-after-375-open-help.jpg');
          }
          assert(!(await look(page)).sideways, 'sideways scroll with help shown');
          assert(rec.coverage.length === cov, 'opening, closing or "i" asked the server: ' + rec.coverage.slice(cov).join(' '));
          const errs = rec.consoleErrors.filter(e => !/Failed to load resource/.test(e));
          assert(errs.length === 0, 'console errors: ' + errs.join(' | '));
        } finally { await ctx.close(); }
      });

      await step(`${where}: the count, Reset advanced settings and the Environment loss Reset; no request`, async () => {
        const { ctx, page, rec } = await newCtx({ phone, theme });
        try {
          await openLink(page);
          const cov = rec.coverage.length;
          await openReachAdvanced(page, { tap: phone });
          // A tap or click near the slider's left end: the lowest power.
          const sl = await box(page, '[data-testid="reach-power"]');
          assert(sl.onTop, 'power slider covered');
          const r = await page.evaluate(() => { const e = document.querySelector('[data-testid="reach-power"]').getBoundingClientRect(); return { x: e.left + 3, y: e.top + e.height / 2 }; });
          if (phone) await page.touchscreen.tap(r.x, r.y); else await page.mouse.click(r.x, r.y);
          await page.waitForTimeout(300);
          let s = await look(page);
          assert(s.summary === 'Advanced · 1 changed' && !s.resetDisabled, 'after the slider ' + JSON.stringify(s));
          assert(/[?&]rpwr=/.test(s.hash), 'rpwr not in the link ' + s.hash);
          const env = await page.evaluate(() => { const e = document.querySelector('[data-testid="reach-env"]'); e.value = '5'; e.dispatchEvent(new Event('input', { bubbles: true })); return true; });
          assert(env);
          s = await look(page);
          assert(s.summary === 'Advanced · 2 changed', 'after env ' + s.summary);
          if (phone) await tapWhenSettled(page, '[data-testid="reach-env-reset"]'); else await page.click('[data-testid="reach-env-reset"]');
          await page.waitForTimeout(300);
          s = await look(page);
          assert(s.summary === 'Advanced · 1 changed', 'the Environment loss Reset ' + s.summary);
          assert(await page.inputValue('[data-testid="reach-env"]') === '25', 'env not back at 25');
          const rb = await box(page, '[data-testid="reach-advanced-reset"]');
          assert(rb.h >= 44 && rb.onTop, 'reset target ' + JSON.stringify(rb));
          if (phone) await tapWhenSettled(page, '[data-testid="reach-advanced-reset"]'); else await page.click('[data-testid="reach-advanced-reset"]');
          await page.waitForTimeout(400);
          s = await look(page);
          assert(s.summary === 'Advanced' && s.resetDisabled, 'after the reset ' + JSON.stringify(s));
          assert(await page.inputValue('[data-testid="reach-power"]') === '22', 'power not back at 22');
          assert(!/[?&](rpwr|renv)=/.test(s.hash), 'the reset kept link values ' + s.hash);
          assert(await page.textContent('[data-testid="reach-budget"]') === 'Maximum path loss 128 dB', 'budget');
          assert(s.open, 'the reset closed Advanced');
          assert(rec.coverage.length === cov, 'a budget change or reset asked the server: ' + rec.coverage.slice(cov).join(' '));
          assert(!s.sideways, 'sideways scroll');
        } finally { await ctx.close(); }
      });

      await step(`${where}: an old link with rsens=-130 stays closed and counts 1 changed`, async () => {
        const { ctx, page, rec } = await newCtx({ phone, theme });
        try {
          await openLink(page, '&rsens=-130');
          const s = await look(page);
          assert(!s.open && s.summary === 'Advanced · 1 changed', JSON.stringify(s));
          assert(rec.coverage.length === 1 && !/sens/.test(rec.coverage[0]), 'requests ' + rec.coverage.join(' '));
          await openReachAdvanced(page, { tap: phone });
          assert(await page.inputValue('[data-testid="reach-sens"]') === '-130', 'the link\'s sensitivity');
          assert(await page.textContent('[data-testid="reach-budget"]') === 'Maximum path loss 133 dB', 'budget at -130');
        } finally { await ctx.close(); }
      });

      await step(`${where}: after a link's receiver height, the reset shows the default 2 m and Calculate asks without it`, async () => {
        const { ctx, page, rec } = await newCtx({ phone, theme });
        try {
          await openLink(page, '&rrx=5');
          assert(rec.coverage.length === 1 && new URLSearchParams(rec.coverage[0]).get('hr') === '5', 'requests ' + rec.coverage.join(' '));
          assert((await look(page)).summary === 'Advanced · 1 changed', 'rrx not counted');
          await openReachAdvanced(page, { tap: phone });
          assert(await page.inputValue('[data-testid="reach-rx"]') === '5', 'the link\'s receiver height');
          if (phone) await tapWhenSettled(page, '[data-testid="reach-advanced-reset"]'); else await page.click('[data-testid="reach-advanced-reset"]');
          await page.waitForTimeout(400);
          const s = await look(page);
          assert(s.summary === 'Advanced' && !/rrx=/.test(s.hash), 'after the reset ' + JSON.stringify(s));
          assert(await page.inputValue('[data-testid="reach-rx"]') === '2', 'the field kept the old result\'s 5 m');
          assert(rec.coverage.length === 1, 'the reset asked the server');
          assert(await page.textContent('[data-testid="reach-calc-note"]') === 'Settings changed, not calculated yet.', 'no mark');
          if (phone) await tapWhenSettled(page, '[data-testid="reach-calculate"]'); else await page.click('[data-testid="reach-calculate"]');
          await page.waitForFunction(() => !document.querySelector('[data-testid="reach-panel"].is-busy'), null, { timeout: 15000 });
          await page.waitForTimeout(300);
          assert(rec.coverage.length === 2 && !new URLSearchParams(rec.coverage[1]).has('hr'), 'Calculate ' + rec.coverage.join(' '));
          assert(await page.inputValue('[data-testid="reach-rx"]') === '2', 'after Calculate');
        } finally { await ctx.close(); }
      });

      await step(`${where}: the owner's values: toggle in view, no change counted, the reset returns to them`, async () => {
        const { ctx, page, rec } = await newCtx({ phone, theme, station: true });
        try {
          await openLink(page);
          let s = await look(page);
          assert(!s.open && s.vis['reach-owner'], 'owner block not in view with Advanced closed ' + JSON.stringify(s));
          const tb = await box(page, '[data-testid="reach-owner-toggle"]');
          assert(tb.onTop, 'owner toggle covered');
          assert(await page.isChecked('[data-testid="reach-owner-toggle"]'), 'owner values off');
          assert(s.summary === 'Advanced', 'the owner\'s values counted ' + s.summary);
          const cov = rec.coverage.length;
          await openReachAdvanced(page, { tap: phone });
          assert(await page.textContent('[data-testid="reach-power-value"]') === '27 dBm (owner)', 'owner power label');
          await page.evaluate(() => { const e = document.querySelector('[data-testid="reach-power"]'); e.value = '22'; e.dispatchEvent(new Event('input', { bubbles: true })); });
          s = await look(page);
          assert(s.summary === 'Advanced · 1 changed', 'the operator\'s power over the owner\'s ' + s.summary);
          if (phone) await tapWhenSettled(page, '[data-testid="reach-advanced-reset"]'); else await page.click('[data-testid="reach-advanced-reset"]');
          await page.waitForTimeout(300);
          s = await look(page);
          assert(s.summary === 'Advanced', 'after the reset ' + s.summary);
          assert(await page.textContent('[data-testid="reach-power-value"]') === '27 dBm (owner)', 'not back at the owner\'s power');
          assert(rec.coverage.length === cov, 'asked the server ' + rec.coverage.slice(cov).join(' '));
          assert(!s.sideways, 'sideways scroll');
        } finally { await ctx.close(); }
      });
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
