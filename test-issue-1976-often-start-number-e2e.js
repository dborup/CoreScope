#!/usr/bin/env node
/**
 * E2E (#1976): Map -> Important links starts with 200 links when coloured by
 * how often (the top 50 by importance are all "Often heard", so one colour
 * showed under a legend of three) and with 50 for Importance; a number the
 * reader has chosen stays. Against the running server (BASE_URL) with routed
 * answers: /api/nodes is a synthetic mesh of 301 repeaters, the neighbour
 * graph 300 links in a chain with scores spread over the three bands (60
 * often, 80 sometimes, 160 rarely; the best 50 are all often heard, the
 * best 200 hold all three). Map tiles are aborted.
 *
 * At 1280x800 (mouse) and 375x560 (touch, real taps), light and dark:
 *   1. A cold #/map?links=often draws 200 links in all three colours; the
 *      slider and its number say 200; the redraw after a map move (the
 *      timer) does not put 50 back; a reload does the same.
 *   2. A cold #/map?links=importance draws 50, slider 50.
 *   3. Colour switched back and forth with a real tap, slider untouched:
 *      200 <-> 50, slider and "Top N links" follow.
 *   4. The slider moved by the keyboard: that number stays in both
 *      colourings and after a reload (it is stored).
 *   5. A stored number is used by a cold ?links=often.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1976-often-start-number-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const SHOTS = process.env.SCREENSHOT_DIR || '';
const N_LINKS = 300;

const pk = (i) => ('n' + String(i).padStart(3, '0') + '1976').padEnd(64, '0');
const NOW = new Date().toISOString();
// A snake over a 20 x 16 grid (about 1.3 x 0.7 degrees) with a little jitter: links join neighbours.
const NODES = [];
for (let i = 0; i <= N_LINKS; i++) {
  const row = Math.floor(i / 20), col = i % 20;
  const c = row % 2 ? 19 - col : col;
  const jit = (k) => ((i * k) % 7) / 700;
  NODES.push({
    public_key: pk(i), name: 'E2E 1976 ' + i, role: 'repeater',
    lat: 55.70 + row * 0.045 + jit(3), lon: 9.10 + c * 0.065 + jit(5),
    last_seen: NOW, last_heard: NOW, first_seen: NOW, advert_count: 10, hash_size: 1,
    usefulness_score: 0.8, bridge_score: 0.5, redundancy_score: 0.5, traffic_share_score: 0.5,
  });
}
// Link i joins node i and i+1; its rank is spread over the chain.
const EDGES = [];
for (let i = 0; i < N_LINKS; i++) {
  const rank = (i * 37) % N_LINKS; // 0 = best
  const score = rank < 60 ? 0.95 - rank * 0.005 : rank < 140 ? 0.59 - (rank - 60) * 0.0035 : 0.29 - (rank - 140) * 0.0017;
  EDGES.push({ source: pk(i), target: pk(i + 1), weight: 30 - (rank % 25), score, bidirectional: true, avg_snr: 5.5, ambiguous: false });
}

// #2081: the same chain with every link often heard, as with a whole
// country in view on real data.
const ONE_BAND_EDGES = EDGES.map((e) => Object.assign({}, e, { score: 0.6 + (e.score % 0.35) }));

// #2081: 200 links, 199 often heard and 1 sometimes, as the phone showed
// with a whole country in view: nearly all in one band.
const NEARLY_EDGES = ONE_BAND_EDGES.slice(0, 200).map((e, i) => (i === 57 ? Object.assign({}, e, { score: 0.45 }) : e));

const VIEWPORTS = [
  { tag: '1280x800', viewport: { width: 1280, height: 800 }, touch: false },
  { tag: '375x560', viewport: { width: 375, height: 560 }, touch: true },
];
const HASH = '#/map?lat=56.05&lon=9.75&zoom=8';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, vp, theme, seed, edges = EDGES) {
  const context = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch, serviceWorkers: 'block' });
  await context.addInitScript(([t, extra]) => {
    if (!sessionStorage.getItem('e2e-1976-seeded')) {
      sessionStorage.setItem('e2e-1976-seeded', '1');
      localStorage.setItem('meshcore-theme', t);
      localStorage.setItem('meshcore-map-clustering', 'false');
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      Object.keys(extra).forEach((k) => localStorage.setItem(k, extra[k]));
    }
  }, [theme, seed || {}]);
  await context.route((u) => !String(u).startsWith(BASE), (r) => r.abort());
  await context.route((u) => new URL(String(u)).pathname === '/api/nodes', (r) => {
    const q = new URL(r.request().url()).searchParams;
    const offset = Number(q.get('offset') || 0), limit = Number(q.get('limit') || 500);
    r.fulfill({ json: { nodes: NODES.slice(offset, offset + limit), total: NODES.length, limit, counts: { repeater: NODES.length } } });
  });
  await context.route((u) => new URL(String(u)).pathname === '/api/observers', (r) => r.fulfill({ json: { observers: [] } }));
  await context.route((u) => new URL(String(u)).pathname === '/api/analytics/neighbor-graph',
    (r) => r.fulfill({ json: { nodes: [], edges, stats: {} } }));
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page._errors = [];
  page.on('pageerror', (e) => page._errors.push(String(e)));
  return page;
}

async function loaded(page) {
  await page.waitForFunction(() => { const m = document.getElementById('leaflet-map'); return m && m.getAttribute('data-loaded') === 'true'; });
}

// What is drawn, by the overlay's own layer: band lines by class, plain lines.
function drawn(page) {
  return page.evaluate(() => {
    const layer = window.__meshcoreMapInternals.getTopRoutesLayerForTesting();
    const out = { total: 0, edge: 0, often: 0, sometimes: 0, rarely: 0, plain: 0 };
    if (!layer) return out;
    layer.eachLayer((l) => {
      const el = l.getElement && l.getElement();
      if (!el) return;
      out.total++;
      const cls = el.getAttribute('class') || '';
      const m = /mc-imp-link-(edge|often|sometimes|rarely)/.exec(cls);
      out[m ? m[1] : 'plain']++;
    });
    return out;
  });
}

function sliderState(page) {
  return page.evaluate(() => ({
    value: document.getElementById('mcTopRoutesN').value,
    label: document.getElementById('mcTopRoutesNVal').textContent,
    stored: localStorage.getItem('meshcore-top-routes-n'),
    colour: Array.from(document.querySelectorAll('#mcTopRoutesColour .btn')).filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.colour)[0],
  }));
}

async function waitForLinks(page, n, colour) {
  const key = colour === 'often' ? 'often' : 'plain';
  await page.waitForFunction(([count, colourKey]) => {
    const layer = window.__meshcoreMapInternals.getTopRoutesLayerForTesting();
    if (!layer) return false;
    let edge = 0, bands = 0, plain = 0;
    layer.eachLayer((l) => {
      const el = l.getElement && l.getElement();
      if (!el) return;
      const cls = el.getAttribute('class') || '';
      if (/mc-imp-link-edge/.test(cls)) edge++;
      else if (/mc-imp-link-(often|sometimes|rarely)/.test(cls)) bands++;
      else plain++;
    });
    return colourKey === 'often' ? (bands === count && edge === count) : plain === count;
  }, [n, key], { timeout: 15000 });
}

async function openControls(page, vp) {
  if (!vp.touch) return;
  if (await page.evaluate(() => document.getElementById('mapControls').classList.contains('collapsed'))) {
    await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 });
    await page.waitForFunction(() => !document.getElementById('mapControls').classList.contains('collapsed'));
  }
  const sel = await page.evaluate(() => {
    const fs = Array.from(document.querySelectorAll('#mapControls fieldset.mc-section'));
    const n = fs.findIndex((f) => f.contains(document.getElementById('mcTopRoutesN')));
    return `#mapControls fieldset.mc-section:nth-of-type(${n + 1}) > legend.mc-label`;
  });
  if (await page.evaluate((s) => document.querySelector(s).getAttribute('aria-expanded') === 'false', sel)) {
    await tapWhenSettled(page, sel, { minHeight: 26 });
    await page.waitForFunction((s) => document.querySelector(s).getAttribute('aria-expanded') === 'true', sel);
  }
}
async function closeControls(page, vp) {
  if (vp.touch && !(await page.evaluate(() => document.getElementById('mapControls').classList.contains('collapsed')))) {
    await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 });
    await page.waitForFunction(() => document.getElementById('mapControls').classList.contains('collapsed'));
  }
}
async function pressColour(page, vp, colour) {
  const sel = `#mcTopRoutesColour .btn[data-colour="${colour}"]`;
  if (vp.touch) await tapWhenSettled(page, sel); else await page.click(sel);
}

async function shot(page, file) {
  if (!SHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/${file}` });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1976 How often starts with 200 links, against ${BASE} ===\n`);

  for (const vp of VIEWPORTS) {
    for (const theme of ['light', 'dark']) {
      const tag = `${vp.tag} ${theme}`;
      await step(`${tag}: a cold links=often draws 200 links in all three colours; a map move and a reload keep 200`, async () => {
        const page = await newPage(browser, vp, theme);
        await page.goto(BASE + '/' + HASH + '&links=often');
        await loaded(page);
        await waitForLinks(page, 200, 'often');
        const d = await drawn(page);
        assert.ok(d.often > 0 && d.sometimes > 0 && d.rarely > 0, 'one colour missing: ' + JSON.stringify(d));
        assert.deepEqual([d.often, d.sometimes, d.rarely], [60, 80, 60]);
        let s = await sliderState(page);
        assert.deepEqual([s.value, s.label, s.stored, s.colour], ['200', '200', null, 'often'], 'start number is not stored: ' + JSON.stringify(s));
        // The timer after a map move: a small pan, then wait well past it.
        await page.evaluate(() => window.__meshcoreMapInternals.getTopRoutesLayerForTesting()._map.panBy([6, 4], { animate: false }));
        await page.waitForTimeout(3 * 150 + 300);
        await waitForLinks(page, 200, 'often');
        s = await sliderState(page);
        assert.deepEqual([s.value, s.label], ['200', '200']);
        await closeControls(page, vp);
        await shot(page, `1976-often-200-${vp.tag}-${theme}.png`);
        await page.reload();
        await loaded(page);
        await waitForLinks(page, 200, 'often');
        s = await sliderState(page);
        assert.deepEqual([s.value, s.label, s.stored], ['200', '200', null]);
        assert.deepEqual(page._errors, []);
        await page.context().close();
      });
    }

    for (const theme of ['light', 'dark']) {
      await step(`${vp.tag} ${theme} #2081: every link drawn often heard says so under the legend; three bands and Importance do not`, async () => {
        const page = await newPage(browser, vp, theme, {}, ONE_BAND_EDGES);
        await page.goto(BASE + '/' + HASH + '&links=often');
        await loaded(page);
        await waitForLinks(page, 200, 'often');
        const d = await drawn(page);
        assert.deepEqual([d.often, d.sometimes, d.rarely], [200, 0, 0], 'the pick does not change: ' + JSON.stringify(d));
        await openControls(page, vp);
        const line = page.locator('#mcTopRoutesOneBand');
        await line.scrollIntoViewIfNeeded();
        assert.equal(await line.isVisible(), true, 'the line is shown');
        assert.equal(await line.textContent(), 'All 200 links shown are often heard. Zoom in to see links heard less often.');
        // Under the legend, inside the panel, nothing cut off or sideways.
        const box = await page.evaluate(() => {
          const l = document.getElementById('mcTopRoutesOneBand').getBoundingClientRect();
          const g = document.getElementById('mcTopRoutesLegend').getBoundingClientRect();
          const p = document.getElementById('mapControls').getBoundingClientRect();
          const el = document.getElementById('mcTopRoutesOneBand');
          return { below: l.top >= g.bottom - 0.5, inside: l.left >= p.left - 0.5 && l.right <= p.right + 0.5, clipped: el.scrollWidth > el.clientWidth + 1,
            sideways: document.scrollingElement.scrollWidth - document.documentElement.clientWidth };
        });
        assert.deepEqual(box, { below: true, inside: true, clipped: false, sideways: 0 });
        await shot(page, `2081-one-band-${vp.tag}-${theme}.png`);
        // The slider moved by the keyboard: the count follows.
        await page.focus('#mcTopRoutesN');
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft'); // 200 -> 170
        await waitForLinks(page, 170, 'often');
        await page.waitForFunction(() => document.getElementById('mcTopRoutesOneBand').textContent.startsWith('All 170 links'));
        // Importance: no line.
        await pressColour(page, vp, 'importance');
        await waitForLinks(page, 170, 'importance');
        assert.equal(await line.isVisible(), false, 'no line under Importance');
        assert.deepEqual(page._errors, []);
        await page.context().close();
      });
    }

    if (vp.touch) {
      for (const theme of ['light', 'dark']) {
        await step(`${vp.tag} ${theme} #2081: 199 of 200 links often heard says "Nearly all" under the legend`, async () => {
          const page = await newPage(browser, vp, theme, {}, NEARLY_EDGES);
          await page.goto(BASE + '/' + HASH + '&links=often');
          await loaded(page);
          await waitForLinks(page, 200, 'often');
          const d = await drawn(page);
          assert.deepEqual([d.often, d.sometimes, d.rarely], [199, 1, 0], 'the pick does not change: ' + JSON.stringify(d));
          await openControls(page, vp);
          const line = page.locator('#mcTopRoutesOneBand');
          await line.scrollIntoViewIfNeeded();
          assert.equal(await line.isVisible(), true, 'the line is shown');
          assert.equal(await line.textContent(), 'Nearly all of the 200 links shown are often heard. Zoom in to see links heard less often.');
          const box = await page.evaluate(() => {
            const el = document.getElementById('mcTopRoutesOneBand');
            const l = el.getBoundingClientRect(), p = document.getElementById('mapControls').getBoundingClientRect();
            return { inside: l.left >= p.left - 0.5 && l.right <= p.right + 0.5, clipped: el.scrollWidth > el.clientWidth + 1,
              sideways: document.scrollingElement.scrollWidth - document.documentElement.clientWidth };
          });
          assert.deepEqual(box, { inside: true, clipped: false, sideways: 0 });
          await shot(page, `2081-nearly-${vp.tag}-${theme}.png`);
          assert.deepEqual(page._errors, []);
          await page.context().close();
        });
      }
    }

    await step(`${vp.tag} #2081: links in all three bands: no one-band line`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + HASH + '&links=often');
      await loaded(page);
      await waitForLinks(page, 200, 'often');
      await openControls(page, vp);
      assert.equal(await page.locator('#mcTopRoutesOneBand').isVisible(), false);
      assert.equal(await page.locator('#mcTopRoutesOneBand').textContent(), '');
      await page.context().close();
    });

    await step(`${vp.tag}: a cold links=importance draws 50, slider 50`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + HASH + '&links=importance');
      await loaded(page);
      await waitForLinks(page, 50, 'importance');
      const s = await sliderState(page);
      assert.deepEqual([s.value, s.label, s.colour], ['50', '50', 'importance']);
      await page.context().close();
    });

    await step(`${vp.tag}: tapping the colour back and forth goes 200 <-> 50; the slider and "Top N links" follow`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + HASH + '&links=importance');
      await loaded(page);
      await waitForLinks(page, 50, 'importance');
      await openControls(page, vp);
      for (const [colour, n] of [['often', 200], ['importance', 50], ['often', 200]]) {
        await pressColour(page, vp, colour);
        await waitForLinks(page, n, colour);
        const s = await sliderState(page);
        assert.deepEqual([s.value, s.label, s.stored], [String(n), String(n), null], colour + ': ' + JSON.stringify(s));
      }
      assert.deepEqual(page._errors, []);
      await page.context().close();
    });

    await step(`${vp.tag}: a number the reader moved stays in both colourings and after a reload`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + HASH + '&links=often');
      await loaded(page);
      await waitForLinks(page, 200, 'often');
      await openControls(page, vp);
      await page.focus('#mcTopRoutesN');
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft'); // 200 -> 170
      await waitForLinks(page, 170, 'often');
      let s = await sliderState(page);
      assert.deepEqual([s.value, s.label, s.stored], ['170', '170', '170']);
      await pressColour(page, vp, 'importance');
      await waitForLinks(page, 170, 'importance');
      await pressColour(page, vp, 'often');
      await waitForLinks(page, 170, 'often');
      s = await sliderState(page);
      assert.deepEqual([s.value, s.label], ['170', '170']);
      await page.reload();
      await loaded(page);
      await waitForLinks(page, 170, 'often');
      s = await sliderState(page);
      assert.deepEqual([s.value, s.label], ['170', '170']);
      assert.deepEqual(page._errors, []);
      await page.context().close();
    });

    await step(`${vp.tag}: a stored number is used by a cold links=often`, async () => {
      const page = await newPage(browser, vp, 'light', { 'meshcore-top-routes-n': '120' });
      await page.goto(BASE + '/' + HASH + '&links=often');
      await loaded(page);
      await waitForLinks(page, 120, 'often');
      const s = await sliderState(page);
      assert.deepEqual([s.value, s.label], ['120', '120']);
      await page.context().close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
