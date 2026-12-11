/**
 * E2E (#1033 items 1 and 1b): the Map legend's icons are the markers'
 * shapes, and Mastedatabasen antenna sites have their own symbol and
 * legend row.
 *
 * Setup, the way the #724 suites do it: /api/config/client gets the `masts`
 * block, /api/masts is a stub with synthetic sites inside each cell, and
 * third-party tiles are a 1x1 PNG. /api/nodes and /api/observers get one
 * recently heard node of each role, plus one observer, around the view, so
 * every role has a drawn marker (the fixture's nodes are in California).
 * Clustering and hash labels are off, so each marker shows its shape.
 *
 * At 1280x800 (mouse) and 375x560 (touch, real taps), light and dark, and
 * at 1280x800 light with the deuteranopia colour-blind preset:
 *   1. each role's legend icon has the shape and the colour of that role's
 *      drawn marker (circle, square, hexagon, triangle, diamond), read from
 *      the DOM; with the preset, both are the preset's --mc-role-* colour;
 *   2. the "Antenna sites" legend row is shown, with "zoom 13+" and the
 *      mast symbol, while the sites overlay is on, and hidden after the
 *      overlay is switched off; in a fresh browser context, hidden on a
 *      cold ?masts=0 load and on Home -> Map with the overlay stored off;
 *   3. the antenna symbol differs from every role marker: each marker
 *      is filled at its centre, while a site's centre pixel on the canvas
 *      is unpainted and its antenna (top) pixel is --mast-site; the legend
 *      glyph is likewise empty at its centre;
 *   4. no console errors.
 *
 * Usage: BASE_URL=http://localhost:13033 node test-issue-1033-map-legend-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes one screenshot per viewport and theme.
 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BASE = process.env.BASE_URL || 'http://localhost:13033';
const SHOT_DIR = process.env.SCREENSHOT_DIR || ''; // optional: one screenshot per case
const MASTS_PATH = '/api/masts';
const MASTS = {
  enabled: true, url: MASTS_PATH, minZoom: 13, cellSizeM: 2000,
  attribution: 'Antenna positions: Mastedatabasen, Digitaliseringsstyrelsen (CC0)',
  sourceUrl: 'https://mastedatabasen.dk/', cellExtent: [219, 3017, 462, 3209],
};
const VIEW = { lat: 56.43, lon: 9.40, zoom: 14 };
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const ROLES = ['repeater', 'companion', 'room', 'sensor'];
// Around the view's centre, ~40 px apart at z14: inside a 375 px phone.
const SPOTS = { repeater: [0.0012, -0.0024], companion: [0.0012, 0.0024], room: [-0.0012, -0.0024], sensor: [-0.0012, 0.0024], observer: [0, 0.0040] };
const SITE_OFFSETS = [[-0.0016, 0], [0.0002, -0.0040]]; // two sites per cell, near the centre
const OBS_ID = 'E2E1033OBSERVER00000000000000000000000000000000000000000000000000';
const SITE_LABEL = '.leaflet-control-layers-overlays label[data-overlay-id="masts-sites"]';

// The page's own cell grid, so each site is served by its one cell only (a
// site in every cell would be drawn on top of itself many times).
const ML = (() => {
  const c = { window: {}, Math, Map, Set, Promise, Object, Array, Number, String, isFinite };
  vm.createContext(c);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'masts-layer.js'), 'utf8'), c);
  return c.window.MastsLayer;
})();
function cellOf(lat, lon) {
  const p = ML.toUTM32(lat, lon);
  return Math.floor(p.e / MASTS.cellSizeM) + ',' + Math.floor(p.n / MASTS.cellSizeM);
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function syntheticNode(role) {
  const [dlat, dlon] = SPOTS[role];
  const now = new Date().toISOString();
  return {
    public_key: ('e2e1033' + role).padEnd(64, '0'), name: 'E2E-1033 ' + role, role,
    lat: VIEW.lat + dlat, lon: VIEW.lon + dlon, last_seen: now, last_heard: now, first_seen: now,
    advert_count: 3, hash_size: 1, multi_byte_status: 'unknown',
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1033 map legend + antenna-site symbol against ${BASE} ===\n`);

  async function newCtx({ theme, phone, preset, mastsOff }) {
    const ctx = await browser.newContext(phone
      ? { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
      : { viewport: { width: 1280, height: 800 } });
    const rec = { consoleErrors: [] };
    await ctx.route(BASE + '/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.masts = MASTS;
      await route.fulfill({ response, json: config });
    });
    await ctx.route((url) => new URL(url).pathname === '/api/nodes', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.nodes = (data.nodes || []).concat(ROLES.map(syntheticNode));
      if (typeof data.total === 'number') data.total += ROLES.length;
      await route.fulfill({ response, json: data });
    });
    await ctx.route((url) => new URL(url).pathname === '/api/observers', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const now = new Date().toISOString();
      data.observers = (data.observers || []).concat([{
        id: OBS_ID, name: 'E2E-1033 observer', iata: 'AAR', last_seen: now, first_seen: now, packet_count: 5,
        lat: VIEW.lat + SPOTS.observer[0], lon: VIEW.lon + SPOTS.observer[1],
      }]);
      await route.fulfill({ response, json: data });
    });
    await ctx.route((url) => new URL(url).pathname === MASTS_PATH, async (route) => {
      const m = /^(\d+),(\d+)$/.exec(new URL(route.request().url()).searchParams.get('cell') || '');
      if (!m) { await route.fulfill({ status: 400, json: { error: 'invalid masts request' } }); return; }
      const key = m[1] + ',' + m[2];
      const sites = SITE_OFFSETS.filter(([dlat, dlon]) => cellOf(VIEW.lat + dlat, VIEW.lon + dlon) === key).map(([dlat, dlon], i) => ({
        lat: VIEW.lat + dlat, lon: VIEW.lon + dlon, street: 'Hedevej', houseNumber: String(i + 1), postcode: '8800', city: 'Viborg',
        stations: ['S' + i], entries: [{ technology: '5G-NR', bandMHz: 3500, service: 'Mobiltelefoni', commissioned: '2022-01-01', interference: false }],
        interference: false, likelyMast: false,
      }));
      await route.fulfill({ status: 200, json: { cell: { e: Number(m[1]), n: Number(m[2]) }, truncated: false, sites } });
    });
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() !== 'image') { await route.abort(); return; }
      await route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    });
    await ctx.addInitScript(({ t, p, off }) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        if (p) localStorage.setItem('meshcore-cb-preset', p); else localStorage.removeItem('meshcore-cb-preset');
        // The overlay switched off in an earlier visit (the layer control's own key).
        if (off && !sessionStorage.getItem('e2e1033-seeded')) { localStorage.setItem('mc-masts', '0'); sessionStorage.setItem('e2e1033-seeded', '1'); }
        localStorage.setItem('meshcore-map-clustering', 'false');
        localStorage.setItem('meshcore-map-hash-labels', 'false');
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', t);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
      let _L;
      Object.defineProperty(window, 'L', {
        configurable: true,
        get() { return _L; },
        set(v) {
          _L = v;
          try { v.Map.addInitHook(function () { (window.__mcMaps = window.__mcMaps || []).push(this); }); } catch (_) {}
        },
      });
    }, { t: theme, p: preset || '', off: !!mastsOff });
    const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') rec.consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => rec.consoleErrors.push(String(e)));
    return { ctx, page, rec };
  }

  async function gotoMap(page, extra) {
    await page.goto(`${BASE}/#/map?lat=${VIEW.lat}&lon=${VIEW.lon}&zoom=${VIEW.zoom}${extra || ''}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 20000 });
    await page.waitForSelector('.leaflet-control-layers', { timeout: 20000 });
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
  }

  // Opens Map Controls with a real click or tap when it is folded away.
  async function openControls(page, phone) {
    if (await page.locator('#mcRoleChecks').isVisible()) return;
    const t = page.locator('#mapControlsToggle');
    if (phone) await t.tap(); else await t.click();
    await page.waitForSelector('#mcRoleChecks label[for="mcRole_repeater"]', { state: 'visible', timeout: 5000 });
  }

  // The geometry an <svg> draws first, read from the live DOM.
  const SHAPE_OF = `(svg) => {
    const el = svg && svg.querySelector('circle, rect, polygon, path');
    if (!el) return 'none';
    const tag = el.tagName.toLowerCase();
    if (tag === 'circle') return 'circle';
    if (tag === 'rect') return 'square';
    if (tag === 'path') return 'path';
    const n = el.getAttribute('points').trim().split(/\\s+/).length;
    return ({ 3: 'triangle', 4: 'diamond', 6: 'hexagon', 10: 'star' })[n] || 'polygon' + n;
  }`;

  async function drawnMarkers(page) {
    return page.evaluate(({ spots, view, shapeOf }) => {
      const shape = eval(shapeOf); // eslint-disable-line no-eval
      const map = (window.__mcMaps || []).filter((m) => m._container && m._container.id === 'leaflet-map').pop();
      const out = {};
      // Markers are drawn at a pixel-snapped position, a few metres off.
      const near = (a, b) => Math.abs(a - b) < 3e-4;
      map.eachLayer((l) => {
        if (!l._icon || !l.getLatLng) return;
        const ll = l.getLatLng();
        for (const role of Object.keys(spots)) {
          if (!near(ll.lat, view.lat + spots[role][0]) || !near(ll.lng, view.lon + spots[role][1])) continue;
          const svg = l._icon.querySelector('svg');
          const el = svg && svg.querySelector('circle, rect, polygon');
          const vb = svg && svg.viewBox.baseVal;
          let filledCentre = false;
          if (el && vb) {
            const p = svg.createSVGPoint(); p.x = vb.width / 2; p.y = vb.height / 2;
            filledCentre = el.getAttribute('fill') !== 'none' && el.isPointInFill(p);
          }
          out[role] = { shape: shape(svg), filledCentre, fill: el ? getComputedStyle(el).fill : 'none' };
        }
      });
      return out;
    }, { spots: SPOTS, view: VIEW, shapeOf: SHAPE_OF });
  }

  async function legendShapes(page) {
    return page.evaluate((shapeOf) => {
      const shape = eval(shapeOf); // eslint-disable-line no-eval
      const out = {};
      for (const role of ['repeater', 'companion', 'room', 'sensor', 'observer']) {
        const lbl = document.querySelector(`#mcRoleChecks label[for="mcRole_${role}"]`);
        out[role] = lbl ? shape(lbl.querySelector('.mc-legend-icon svg')) : 'missing';
      }
      return out;
    }, SHAPE_OF);
  }

  // Each role's legend icon fill and its --mc-role-* colour, as computed rgb().
  async function legendColours(page) {
    return page.evaluate(() => {
      const out = {};
      for (const role of ['repeater', 'companion', 'room', 'sensor', 'observer']) {
        const el = document.querySelector(`#mcRoleChecks label[for="mcRole_${role}"] .mc-legend-icon svg`);
        const g = el && el.querySelector('circle, rect, polygon');
        const tmp = document.createElement('span');
        tmp.style.color = `var(--mc-role-${role})`;
        document.body.appendChild(tmp);
        out[role] = { legend: g ? getComputedStyle(g).fill : 'missing', role: getComputedStyle(tmp).color };
        tmp.remove();
      }
      return out;
    });
  }

  // Waits for the map, then checks the legend row stays hidden.
  async function expectRowHidden(page, phone, why) {
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 20000 });
    await page.waitForSelector('.leaflet-control-layers', { timeout: 20000 });
    await openControls(page, phone);
    await page.waitForTimeout(400);
    const on = await page.evaluate(() => {
      const m = (window.__mcMaps || []).filter((x) => x._container && x._container.id === 'leaflet-map').pop();
      return !!(m && m._mcMastsSitesLayer && m.hasLayer(m._mcMastsSitesLayer));
    });
    assert(!on, 'the sites overlay is on ' + why);
    const row = await mastsRow(page);
    assert(row && row.hidden && !row.shown, 'row shown ' + why + ': ' + JSON.stringify(row));
    const legend = await legendShapes(page);
    assert(!Object.values(legend).includes('missing'), 'role legend missing');
  }

  async function mastsRow(page) {
    return page.evaluate(() => {
      const el = document.getElementById('mcLegendMasts');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const svg = el.querySelector('svg.mc-mast-glyph');
      let centreFilled = null;
      if (svg) {
        const p = svg.createSVGPoint(); p.x = 8; p.y = 8;
        centreFilled = Array.from(svg.querySelectorAll('path, circle')).some((g) => g.getAttribute('fill') !== 'none' && g.isPointInFill(p));
      }
      return { hidden: el.hidden, shown: !el.hidden && r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none', text: el.textContent.replace(/\s+/g, ' ').trim(), glyph: !!svg, centreFilled };
    });
  }

  // A drawn site's canvas pixels: its centre and its antenna (top).
  async function sitePixels(page) {
    return page.evaluate(() => {
      const map = (window.__mcMaps || []).filter((m) => m._mcMasts).pop();
      if (!map) return { error: 'no masts controller' };
      const sites = [];
      map._mcMasts.groups.sites.eachLayer((cell) => cell.eachLayer((m) => sites.push(m)));
      if (!sites.length) return { error: 'no site drawn' };
      const m = sites[0];
      const canvas = m._renderer && m._renderer._container;
      if (!canvas || canvas.tagName !== 'CANVAS') return { error: 'site not on a canvas' };
      const cr = canvas.getBoundingClientRect(), mr = map.getContainer().getBoundingClientRect();
      const pt = map.latLngToContainerPoint(m.getLatLng());
      const sx = canvas.width / cr.width, sy = canvas.height / cr.height;
      const ctx = canvas.getContext('2d');
      const px = (dx, dy) => {
        const x = Math.round((mr.left + pt.x + dx - cr.left) * sx), y = Math.round((mr.top + pt.y + dy - cr.top) * sy);
        return Array.from(ctx.getImageData(x, y, 1, 1).data);
      };
      const tmp = document.createElement('span');
      tmp.style.color = 'var(--mast-site)';
      document.body.appendChild(tmp);
      const site = getComputedStyle(tmp).color.match(/\d+/g).map(Number);
      tmp.remove();
      const half = m.getRadius();
      return { centre: px(0, 0), antenna: px(0, -half + 3 * half / 8), site, count: sites.length };
    });
  }

  const CASES = [
    { phone: false, theme: 'light' }, { phone: false, theme: 'dark' },
    { phone: true, theme: 'light' }, { phone: true, theme: 'dark' },
    { phone: false, theme: 'light', preset: 'deut' },
  ];
  for (const { phone, theme, preset } of CASES) {
    const tag = `${phone ? '375x560 touch' : '1280x800'} ${theme}${preset ? ' ' + preset : ''}`;
    const { ctx, page, rec } = await newCtx({ theme, phone, preset });
    const coldErrors = []; // from the fresh contexts below
    try {
      await gotoMap(page);
      await page.waitForFunction(() => {
        const m = (window.__mcMaps || []).filter((x) => x._mcMasts).pop();
        return m && m._mcMasts.stats().attached > 0;
      }, null, { timeout: 15000 });
      await page.waitForTimeout(400);
      await openControls(page, phone);

      await step(`${tag}: each legend icon has its drawn marker's shape`, async () => {
        const drawn = await drawnMarkers(page);
        const legend = await legendShapes(page);
        for (const role of Object.keys(SPOTS)) {
          assert(drawn[role], `no drawn ${role} marker`);
          assert(legend[role] === drawn[role].shape, `${role}: legend ${legend[role]} vs marker ${drawn[role].shape}`);
        }
        assert(new Set(Object.values(legend)).size === 5, 'legend shapes are not five different ones: ' + JSON.stringify(legend));
      });

      await step(`${tag}: each legend icon has its drawn marker's colour`, async () => {
        if (preset) {
          const on = await page.evaluate(() => document.body.getAttribute('data-cb-preset'));
          assert(on === preset, 'the preset is not applied: ' + on);
        }
        const drawn = await drawnMarkers(page);
        const cols = await legendColours(page);
        for (const role of Object.keys(SPOTS)) {
          assert(cols[role].legend === drawn[role].fill, `${role}: legend ${cols[role].legend} vs marker ${drawn[role].fill}`);
          assert(cols[role].legend === cols[role].role, `${role}: legend ${cols[role].legend} vs --mc-role-${role} ${cols[role].role}`);
        }
        assert(new Set(Object.values(cols).map((c) => c.legend)).size >= 4, 'legend colours collapse: ' + JSON.stringify(cols));
      });

      await step(`${tag}: the "Antenna sites" row is shown with the layer on`, async () => {
        const row = await mastsRow(page);
        assert(row && row.shown, 'row not shown: ' + JSON.stringify(row));
        assert(row.text === 'Antenna sites (zoom 13+)', 'row text: ' + row.text);
        assert(row.glyph, 'row has no mast symbol');
      });

      await step(`${tag}: the antenna symbol differs from every role marker`, async () => {
        const drawn = await drawnMarkers(page);
        for (const role of Object.keys(SPOTS)) assert(drawn[role].filledCentre, `${role} marker is not filled at its centre`);
        const p = await sitePixels(page);
        assert(!p.error, p.error);
        assert(p.centre[3] < 40, `the site's centre is painted (rgba ${p.centre})`);
        assert(p.antenna[3] > 150, `the antenna is not painted (rgba ${p.antenna})`);
        const d = Math.max(...[0, 1, 2].map((i) => Math.abs(p.antenna[i] - p.site[i])));
        assert(d <= 40, `the antenna is not --mast-site: rgba ${p.antenna} vs ${p.site}`);
        const legend = await legendShapes(page);
        const row = await mastsRow(page);
        assert(row.centreFilled === false, 'the legend symbol is filled at its centre');
        assert(!Object.values(legend).includes('path'), 'a role legend icon is drawn like the mast symbol');
      });

      await step(`${tag}: the row's zoom hint follows a raised gate`, async () => {
        // What customize-v2 does when the gate moves: new settings on
        // SITE_CONFIG.masts, then masts-defaults-changed.
        const setGate = (z) => page.evaluate((zoom) => {
          window.SITE_CONFIG = window.SITE_CONFIG || {};
          window.SITE_CONFIG.masts = Object.assign({}, window.SITE_CONFIG.masts, { minZoom: zoom });
          window.dispatchEvent(new CustomEvent('masts-defaults-changed'));
        }, z);
        const rowText = (t) => page.waitForFunction((want) => {
          const el = document.getElementById('mcLegendMasts');
          return el && !el.hidden && el.textContent.replace(/\s+/g, ' ').trim() === want;
        }, t, { timeout: 5000 });
        await setGate(15);
        await rowText('Antenna sites (zoom 15+)').catch(async () => { throw new Error('row text after a raise to 15: ' + (await mastsRow(page)).text); });
        await setGate(13);
        await rowText('Antenna sites (zoom 13+)').catch(async () => { throw new Error('row text after a return to 13: ' + (await mastsRow(page)).text); });
      });

      if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, `legend-${phone ? 'phone' : 'desk'}-${theme}.png`) });

      await step(`${tag}: switching the sites overlay off hides the row`, async () => {
        const toggle = page.locator('.leaflet-control-layers');
        if (phone) {
          // Map Controls covers the layer list on a phone; fold it first.
          await page.locator('#mapControlsToggle').tap();
          await page.locator('#mcRoleChecks').waitFor({ state: 'hidden', timeout: 5000 });
          await toggle.locator('.leaflet-control-layers-toggle').tap();
        } else {
          await toggle.hover();
        }
        const input = page.locator(SITE_LABEL + ' input');
        await input.waitFor({ state: 'visible', timeout: 5000 });
        if (phone) await input.tap(); else await input.click();
        await page.waitForFunction(() => document.getElementById('mcLegendMasts').hidden, null, { timeout: 5000 });
        const row = await mastsRow(page);
        assert(!row.shown, 'row still shown after the overlay was switched off');
      });

    } finally {
      await ctx.close();
    }

    // A fresh context each, so nothing the steps above stored (the
    // layer control writes mc-masts=0) hides the row for them.
    if (!preset) {
      await step(`${tag}: a cold ?masts=0 load starts without the row`, async () => {
        const c = await newCtx({ theme, phone });
        try {
          await c.page.goto(`${BASE}/#/map?lat=${VIEW.lat}&lon=${VIEW.lon}&zoom=${VIEW.zoom}&masts=0`, { waitUntil: 'domcontentloaded' });
          await expectRowHidden(c.page, phone, 'on a cold ?masts=0 load');
        } finally { coldErrors.push(...c.rec.consoleErrors); await c.ctx.close(); }
      });

      await step(`${tag}: Home -> Map with the overlay stored off starts without the row`, async () => {
        const c = await newCtx({ theme, phone, mastsOff: true });
        try {
          await c.page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
          const link = phone ? c.page.locator('[data-bottom-nav-tab="map"]') : c.page.locator('.nav-link[data-route="map"]');
          await link.waitFor({ state: 'visible', timeout: 15000 });
          if (phone) await link.tap(); else await link.click();
          await c.page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 5000 });
          await expectRowHidden(c.page, phone, 'on Home -> Map with the overlay off');
        } finally { coldErrors.push(...c.rec.consoleErrors); await c.ctx.close(); }
      });
    }

    await step(`${tag}: no console errors`, async () => {
      const errs = rec.consoleErrors.concat(coldErrors).filter((e) => !/Failed to load resource|net::ERR_/.test(e));
      assert(errs.length === 0, errs.join(' | '));
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
