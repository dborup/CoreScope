/**
 * E2E (#1033 bug part B, item 2): the Path profile never stays on
 * "Measuring…" when /api/terrain/profile fails.
 *
 * On v0.2.10 the panel sat on "Measuring the terrain along the path…" for
 * at least 45 s while the endpoint was failing upstream, with no error and
 * no way to try again short of re-picking the path.
 *
 * The client config gets the `dhm` block with profile: true (as in
 * test-issue-839-profile-ux-e2e.js) and the profile is opened from its deep
 * link, so no picking is involved. /api/terrain/profile is answered by a
 * stub that, per request, answers 502, 504, never, or a real profile.
 *
 * At 1280x800 and 375x560:
 *   - a 502 and a 504 each end in the error state: an error status that
 *     says the failure is temporary, the "No profile" chip, a visible
 *     "Try again" button inside the viewport;
 *   - a request that never answers ends in the same state once the
 *     client's timeout passes (the page clock is fast-forwarded past it);
 *   - Try again measures again and draws the chart when the server
 *     answers; the panel stays usable (Close works);
 * no page errors.
 *
 * Usage: BASE_URL=http://localhost:13800 node test-issue-1033-profile-error-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13800';
const PROFILE_PATH = '/api/terrain/profile';
const ATTRIBUTION = 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0';
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort',
  minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
  attribution: ATTRIBUTION,
};
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC',
  'base64');
const VIEW = { lat: 37.5, lon: -122.85, zoom: 10 };
const LINK = 'profile=37.55000,-122.80000,37.45000,-122.90000';
const D = 13600;

const VIEWPORTS = [
  { name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
  { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function profileFor(q) {
  const end = { lat: 37.5, lon: -122.85, kind: 'point', groundM: 40, antennaM: 2, antennaSource: 'point-default', assumed: true };
  const samples = [];
  for (let i = 0; i < 40; i++) {
    const d = Math.round(D * i / 39 * 10) / 10;
    samples.push({ d, dtm: 30 + 12 * Math.sin(d / 900), dsm: 40 + 12 * Math.sin(d / 900) });
  }
  return {
    a: end, b: Object.assign({}, end, { lat: 37.45 }),
    distanceM: D, stepM: 11.7, sampleCount: 40, model: q.get('model') === 'dtm' ? 'dtm' : 'both',
    coverage: { state: 'full', pct: 100, firstGapM: null }, samples,
    physics: { freqMHz: 869.618, freqSource: 'firmware', lambdaM: 0.34474, k: 1.3333333333333333, kSource: 'default', f1MaxM: 32.14 },
    verdict: { state: 'clear', model: 'dtm', criterion: 0.6, worstClearanceM: 41.2, worstAtM: 5000, worstF1Fraction: 1.4 },
    attribution: ATTRIBUTION,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1033 Path profile error state against ${BASE} ===\n`);

  /* answers: what each profile request gets in turn ('502', '504',
   * 'hang', 'ok'); the last one repeats. */
  async function newCtx(vp, answers, clock) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    const rec = { profile: 0, errors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = DHM_BLOCK;
      delete config.skraafoto;
      await route.fulfill({ response, json: config });
    });
    await ctx.route(url => new URL(url).pathname === PROFILE_PATH, async (route) => {
      const kind = answers[Math.min(rec.profile, answers.length - 1)];
      rec.profile++;
      if (kind === 'hang') return; // never answered; the page must give up
      if (kind === '502') { await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'terrain data unavailable' }) }); return; }
      if (kind === '504') { await route.fulfill({ status: 504, contentType: 'application/json', body: JSON.stringify({ error: 'terrain data timed out' }) }); return; }
      const u = new URL(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(profileFor(u.searchParams)) });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, route => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    await ctx.route(url => new URL(url).pathname === '/api/map/dhm/wms', route => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('meshcore-map-clustering', 'false');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    const page = await ctx.newPage();
    if (clock) await page.clock.install();
    page.on('console', m => {
      // The stubbed failures are the case under test.
      if (m.type() === 'error' && !/status of 50[24]/.test(m.text())) rec.errors.push(m.text());
    });
    page.on('pageerror', e => rec.errors.push(String(e)));
    return { ctx, page, rec };
  }

  async function openProfile(page) {
    await page.goto(`${BASE}/#/map?lat=${VIEW.lat}&lon=${VIEW.lon}&zoom=${VIEW.zoom}&${LINK}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 30000 });
    await page.waitForSelector('.tp-panel.is-open [data-testid="tp-status"]', { timeout: 15000 });
  }

  async function panelState(page) {
    return page.evaluate(() => {
      const st = document.querySelector('[data-testid="tp-status"]');
      const chip = document.querySelector('[data-testid="tp-verdict"]');
      const retry = document.querySelector('[data-testid="tp-retry"]');
      let retryOk = false;
      if (retry) {
        const r = retry.getBoundingClientRect();
        const hit = r.width && r.height ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
        retryOk = !!hit && retry.contains(hit) && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
      }
      return {
        status: st ? st.textContent : null,
        error: !!(st && st.classList.contains('tp-error')),
        chip: chip ? chip.textContent : null,
        retry: !!retry, retryOk,
        chart: !!document.querySelector('[data-testid="tp-chart"] .tp-plot svg'),
        open: !!document.querySelector('.tp-panel.is-open'),
      };
    });
  }

  async function expectError(page, label, wordsRe) {
    await page.waitForSelector('[data-testid="tp-status"].tp-error', { timeout: 8000 })
      .catch(async () => { throw new Error(label + ': no error state; panel = ' + JSON.stringify(await panelState(page))); });
    const s = await panelState(page);
    assert(!/Measuring/.test(s.status), label + ': still measuring: ' + s.status);
    assert(wordsRe.test(s.status), label + ': status ' + JSON.stringify(s.status));
    assert(/temporary/i.test(s.status), label + ': the status does not say it is temporary: ' + s.status);
    assert(/No profile/.test(s.chip), label + ': chip ' + JSON.stringify(s.chip));
    assert(s.retry && s.retryOk, label + ': no reachable Try again button: ' + JSON.stringify(s));
  }

  async function retryAndDraw(page, rec, label) {
    const before = rec.profile;
    await page.click('[data-testid="tp-retry"]');
    await page.waitForSelector('[data-testid="tp-chart"] .tp-plot svg', { timeout: 8000 })
      .catch(async () => { throw new Error(label + ': Try again drew no chart; panel = ' + JSON.stringify(await panelState(page))); });
    assert(rec.profile === before + 1, label + ': Try again issued ' + (rec.profile - before) + ' requests');
    const s = await panelState(page);
    assert(!s.error && !s.retry, label + ': the error stayed after a good answer: ' + JSON.stringify(s));
  }

  for (const vp of VIEWPORTS) {
    for (const [code, re] of [['502', /unavailable/i], ['504', /took too long/i]]) {
      await step(vp.name + ': a ' + code + ' ends in a temporary error with Try again, which then draws', async () => {
        const { ctx, page, rec } = await newCtx(vp, [code, 'ok']);
        try {
          await openProfile(page);
          await expectError(page, code, re);
          await retryAndDraw(page, rec, code);
          await page.click('[data-testid="tp-close"]');
          await page.waitForFunction(() => !document.querySelector('.tp-panel.is-open'), null, { timeout: 3000 });
          assert(rec.errors.length === 0, 'errors: ' + rec.errors.join(' | '));
        } finally { await ctx.close(); }
      });
    }

    await step(vp.name + ': a request that never answers times out into the same error state', async () => {
      const { ctx, page, rec } = await newCtx(vp, ['hang', 'ok'], true);
      try {
        await openProfile(page);
        await page.waitForFunction(() => /Measuring/.test((document.querySelector('[data-testid="tp-status"]') || {}).textContent || ''), null, { timeout: 8000 });
        assert(rec.profile === 1, 'requests before the timeout: ' + rec.profile);
        // Within the server's own 25 s deadline nothing gives up yet.
        await page.clock.fastForward(20000);
        await page.waitForTimeout(200);
        assert(/Measuring/.test((await panelState(page)).status), 'gave up before the server deadline');
        // Well past the client timeout: on v0.2.10 the panel was still measuring.
        await page.clock.fastForward(30000);
        await expectError(page, 'hang', /took too long/i);
        await retryAndDraw(page, rec, 'hang');
        assert(rec.errors.length === 0, 'errors: ' + rec.errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
