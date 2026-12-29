/**
 * E2E (#332): no page may request a tile from basemaps.cartocdn.com.
 *
 * Several maps used to build their tile URL from a hard-coded CARTO
 * template instead of the operator's configured dark/light provider.
 * Keyless CARTO raster tiles have been stamped "API KEY REQUIRED" since
 * August 2026, so those maps rendered watermarked tiles even on an
 * instance configured for Esri/OpenTopoMap/OSM.
 *
 * This test drives a real browser over every surface named in the issue —
 * the main map, Live, node detail, the Analytics -> Subpaths minimap, the
 * packet-path modal, the Areas (position-gap) node map and both customizer
 * geo-filter previews — in BOTH themes, and asserts:
 *
 *   1. zero network requests to basemaps.cartocdn.com,
 *   2. at least one tile request that DOES go to the expected provider
 *      host (so "no CARTO" can't pass by the map simply never loading), and
 *   3. that the map's tile pane carries the resolved provider's
 *      invertFilter — present when the provider declares one, absent when
 *      it does not. The #332 dark default (osm-dark) is the LIGHT OSM
 *      template plus an invert filter, so a map that attaches tiles but
 *      skips the filter renders a light basemap inside a dark page.
 *
 * #364/#390 extend it: an operator's legacy raw tile URL (`tiles.light` /
 * `tiles.dark`, or `map.tiles.lightUrl` / `darkUrl`) must reach the real
 * network requests of the surfaces above, per theme, and must not borrow a
 * registry provider's credit, reference overlay or invert filter — a raw
 * dark tileset inverted on top of being dark renders light.
 *
 * Third-party tile IMAGE requests are stubbed with a 1x1 PNG at the route
 * level: the point is which URL the page asks for, not what comes back,
 * and CI has no business reaching a tile CDN. Everything else off-origin
 * (the Leaflet/Chart.js bundles the pages load from unpkg) is allowed
 * through unchanged — stubbing those breaks the maps outright.
 *
 * Usage:
 *   BASE_URL=http://localhost:13800 node test-issue-332-no-carto-tiles-e2e.js
 *
 * Optional: EXPECT_TILE_HOST_DARK / EXPECT_TILE_HOST_LIGHT override the
 * host each theme's maps are expected to hit. Both default to
 * 'tile.openstreetmap.org', the keyless built-in fallback a server with no
 * map.tiles config resolves to (what CI runs). Point them at a configured
 * provider's host to verify a specific operator configuration, e.g.
 *   EXPECT_TILE_HOST_DARK=server.arcgisonline.com \
 *   EXPECT_TILE_HOST_LIGHT=tile.opentopomap.org node <this file>
 * against a server whose config.json sets darkDefault/lightDefault to
 * 'esri-darkgray-labels' / 'opentopomap' and enables both providers
 * (map.tiles.providers.esri.enabled and .opentopomap.enabled; both are
 * opt-in, Esri since #728).
 */
'use strict';
const { chromium } = require('playwright');
const { unlockSiteAdmin } = require('./tests/e2e-site-admin'); // #1033 E: admin tabs

const BASE = process.env.BASE_URL || 'http://localhost:13800';
const CARTO_HOST = 'basemaps.cartocdn.com';
// The keyless built-in fallback (#332) — what a server with no map.tiles
// config resolves to, in both themes.
const OSM_HOST = 'tile.openstreetmap.org';
const EXPECT = {
  dark:  process.env.EXPECT_TILE_HOST_DARK  || OSM_HOST,
  light: process.env.EXPECT_TILE_HOST_LIGHT || OSM_HOST,
};
// A node with lat/lon in test-fixtures/e2e-fixture.db, so the detail page
// actually renders its inset map.
const NODE_KEY = process.env.NODE_KEY ||
  '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9';

// 1x1 transparent PNG — stands in for every third-party tile.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });

  console.log(`\n=== #332 no-CARTO tile requests against ${BASE} ===`);
  console.log(`    expected tile host — dark: ${EXPECT.dark}  light: ${EXPECT.light}\n`);

  // One fresh context per surface so the recorded request list is scoped,
  // and so a tile cached by an earlier page can't mask a later regression.
  async function withPage(theme, fn, options = {}) {
    const ctx = await browser.newContext();
    const tiles = [];
    if (options.clientConfig) {
      await ctx.route(BASE + '/api/config/client', async (route) => {
        const response = await route.fetch();
        const config = await response.json();
        // Override only the tile config; keep the fixture's other feature
        // switches. Legacy cfg.tiles has precedence in the real loader.
        delete config.tiles;
        if (options.clientConfig.tiles) config.tiles = options.clientConfig.tiles;
        config.map = Object.assign({}, config.map, options.clientConfig.map || {});
        await route.fulfill({ response, json: config });
      });
    }
    // Record + stub off-origin IMAGE requests only (tiles). Scripts and
    // stylesheets — Leaflet, Chart.js — must load for real or no map exists.
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, async (route) => {
      if (route.request().resourceType() !== 'image') { await route.continue(); return; }
      tiles.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    });
    // Pin the theme before any app script runs, so the very first tile
    // attach already uses the theme under test. addInitScript can run before
    // <html> exists, so set it again on DOMContentLoaded.
    // 'meshcore-theme' is the key index.html's inline bootstrap and
    // app.js applyTheme() both read; setting data-theme alone is undone by
    // them on load.
    await ctx.addInitScript(({ theme: t, lightProvider }) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        if (lightProvider) localStorage.setItem('mc-light-tile-provider', lightProvider);
      } catch (_) {}
      const apply = () => {
        try { document.documentElement.setAttribute('data-theme', t); } catch (_) {}
      };
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme, lightProvider: options.lightProvider });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => console.error('    [pageerror]', e.message));
    try { await fn(page, tiles); }
    finally { await ctx.close(); }
  }

  // #1857: the state check() reads. The client config is in (the tile
  // control is built again from it in the same step), the map in
  // paneSelector has tiles, and every tile image on the page has loaded. A
  // tile's request is pushed to tiles[] before its image completes, so every
  // request of the drawn maps is in by then.
  // check() also says that NO CARTO request was made, and a request a timer
  // makes after the tiles are in is not in that state (PR #1870 review). So
  // the call also lasts at least tailMs, counted from the call: the fixed
  // wait the step had before #1857.
  async function tilesLoaded(page, paneSelector, tailMs) {
    const until = Date.now() + tailMs;
    await page.evaluate(() => window.MeshConfigReady).catch(() => {});
    await page.waitForFunction((sel) => {
      const pane = document.querySelector(sel);
      if (!pane || !pane.querySelector('img.leaflet-tile')) return false;
      return Array.from(document.querySelectorAll('img.leaflet-tile')).every((i) => i.complete);
    }, paneSelector, { timeout: 15000 });
    const rest = until - Date.now();
    if (rest > 0) await page.waitForTimeout(rest);
  }

  function check(label, tiles, { requireHit = true, expectHost = null } = {}) {
    const carto = tiles.filter((u) => u.indexOf(CARTO_HOST) !== -1);
    assert(carto.length === 0,
      `${label}: ${carto.length} request(s) to ${CARTO_HOST} — first: ${carto[0]}`);
    if (requireHit) {
      const host = expectHost || OSM_HOST;
      const hits = tiles.filter((u) => u.indexOf(host) !== -1);
      assert(hits.length > 0,
        `${label}: no tile request to ${host} — the map did not load, ` +
        `so "0 CARTO requests" proves nothing. Saw: ${JSON.stringify(tiles.slice(0, 5))}`);
    }
  }

  // The provider's own invertFilter must reach the map's tile pane — not a
  // hard-coded expectation, so this holds for any configured provider:
  // osm-dark declares one, esri-darkgray-labels and every light style do
  // not. Read from the page, so a differently-configured server still
  // asserts the right thing.
  async function checkFilter(page, paneSelector, theme, label) {
    const want = await page.evaluate((t) => {
      try {
        const s = window.MC_getTileSpec && window.MC_getTileSpec(t);
        return (s && s.invertFilter) || '';
      } catch (_) { return ''; }
    }, theme);
    const got = await page.$eval(paneSelector, (el) => getComputedStyle(el).filter);
    const has = !!got && got !== 'none';
    if (want) {
      assert(has, `${label}: the resolved ${theme} provider declares invertFilter ` +
        `"${want}" but ${paneSelector} computes filter "${got}" — an un-inverted ` +
        `light basemap would render inside a ${theme} page`);
    } else {
      assert(!has, `${label}: the resolved ${theme} provider declares no invertFilter ` +
        `but ${paneSelector} computes filter "${got}"`);
    }
  }

  for (const theme of ['dark', 'light']) {
    console.log(`── theme: ${theme} ──`);

    await step(`[${theme}] /#/map requests no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#leaflet-map .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '#leaflet-map .leaflet-tile-pane', 1500);
        check('map', tiles, { expectHost: EXPECT[theme] });
        await checkFilter(page, '#leaflet-map .leaflet-tile-pane', theme, 'map');
      });
    });

    await step(`[${theme}] /#/live requests no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '.leaflet-tile-pane', 1500);
        check('live', tiles, { expectHost: EXPECT[theme] });
        await checkFilter(page, '.leaflet-tile-pane', theme, 'live');
      });
    });

    await step(`[${theme}] node detail inset map requests no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/nodes/' + NODE_KEY, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '.leaflet-tile-pane', 1500);
        check('node detail', tiles, { expectHost: EXPECT[theme] });
        await checkFilter(page, '.leaflet-tile-pane', theme, 'node detail');
      });
    });

    // Analytics -> Subpaths: click route rows until one has >=2 located
    // nodes, which is what makes renderSubpathDetail() mount #subpathMap.
    // This minimap used L.tileLayer(getTileUrl()) with no invertFilter, so
    // the #332 dark default rendered an un-inverted light basemap here.
    await step(`[${theme}] Analytics → Subpaths minimap requests no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
        const tab = page.locator('.tab-btn[data-tab="subpaths"]');
        await tab.waitFor({ timeout: 15000 });
        await tab.click();
        await page.waitForSelector('tr[data-hops]', { timeout: 15000 });
        const rows = page.locator('tr[data-hops]');
        const total = Math.min(await rows.count(), 15);
        assert(total > 0, 'the fixture served no subpath rows to open');
        tiles.length = 0;
        let mounted = false;
        for (let i = 0; i < total && !mounted; i++) {
          await rows.nth(i).click();
          try {
            await page.waitForSelector('#subpathMap .leaflet-tile-pane', { state: 'attached', timeout: 3000 });
            mounted = true;
          } catch (_) { /* this route has <2 located nodes — try the next */ }
        }
        assert(mounted, `no subpath route out of ${total} mounted #subpathMap — ` +
          'the minimap never rendered, so this step would prove nothing');
        await tilesLoaded(page, '#subpathMap .leaflet-tile-pane', 1500);
        check('analytics subpath minimap', tiles, { expectHost: EXPECT[theme] });
        await checkFilter(page, '#subpathMap .leaflet-tile-pane', theme, 'analytics subpath minimap');
      });
    });

    // The packet-path modal, reached the way a shared link reaches it:
    // #/packets/<hash>?viewPath=1. The hash is discovered at runtime so the
    // step does not depend on a particular fixture row surviving a freshen.
    await step(`[${theme}] packet-path map requests no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#packetsTable, .data-table', { timeout: 15000 });
        const hash = await page.evaluate(async () => {
          const r = await fetch('/api/packets?limit=40&timeWindow=0');
          const d = await r.json();
          for (const p of (d.packets || [])) {
            if (!p.hash) continue;
            try {
              const pr = await fetch('/api/packets/' + encodeURIComponent(p.hash) + '/path');
              if (!pr.ok) continue;
              const pd = await pr.json();
              for (const b of (pd.branches || [])) {
                const pts = (b.points || []).filter((q) => q.lat != null && q.lon != null);
                if (pts.length || (b.observer && b.observer.lat != null)) return p.hash;
              }
            } catch (_) {}
          }
          return null;
        });
        assert(hash, 'no fixture packet has a plottable relay path — cannot open the packet-path map');
        tiles.length = 0;
        await page.goto(BASE + '/#/packets/' + hash + '?viewPath=1', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#packetPathMapContainer .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '#packetPathMapContainer .leaflet-tile-pane', 1500);
        check('packet-path map', tiles, { expectHost: EXPECT[theme] });
        await checkFilter(page, '#packetPathMapContainer .leaflet-tile-pane', theme, 'packet-path map');
      });
    });

    // Areas. The Analytics -> Areas TAB mounts no Leaflet map at all (its
    // position-gap rows are not clickable there), so the old step asserted
    // nothing. The Areas map that exists is AreaNodesMap, opened from a
    // position-gap row in the Position-Fix Coverage Gaps tool. The committed
    // fixture has no estimated positions, so there is no row to click: drive
    // the modal's own public entry point with synthetic points instead. The
    // production tile-attach path is identical either way — only the markers
    // come from the test.
    await step(`[${theme}] Areas (position-gap) node map requests no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/tools/position-gaps', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window.AreaNodesMap && window.L), null, { timeout: 15000 });
        tiles.length = 0;
        await page.evaluate(() => {
          window.AreaNodesMap.open('#332 E2E area', [
            { name: 'A', lat: 37.5, lon: -122.3, approximated: true },
            { name: 'B', lat: 37.9, lon: -122.1, approximated: true },
          ]);
        });
        await page.waitForSelector('#areaNodesMapContainer .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '#areaNodesMapContainer .leaflet-tile-pane', 1500);
        check('area-nodes map', tiles, { expectHost: EXPECT[theme] });
        await checkFilter(page, '#areaNodesMapContainer .leaflet-tile-pane', theme, 'area-nodes map');
      });
    });

    await step(`[${theme}] customizer geo-filter previews request no CARTO tiles`, async () => {
      await withPage(theme, async (page, tiles) => {
        await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#customizeToggle', { timeout: 15000 });
        // Drop the map's own tiles so the next requests come from the
        // customizer previews alone.
        await tilesLoaded(page, '#leaflet-map .leaflet-tile-pane', 1200);
        tiles.length = 0;
        await unlockSiteAdmin(page);
        await page.click('#customizeToggle');
        const gfTab = page.locator('.cust-tab[data-tab="geofilter"]');
        await gfTab.waitFor({ timeout: 15000 });
        await gfTab.click();
        await page.waitForSelector('#cv2-gf-map .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '#cv2-gf-map .leaflet-tile-pane', 1500);
        // Both previews are deliberately LIGHT-styled whatever the app theme
        // is, so they resolve the configured light provider in both passes.
        check('customizer geo-filter tab', tiles, { expectHost: EXPECT.light });

        // Clicking the inset opens the full-screen modal preview — the
        // second site that used to hard-code CARTO.
        tiles.length = 0;
        await page.click('#cv2-gf-map');
        await page.waitForSelector('#cv2-gf-modal-map .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
        await tilesLoaded(page, '#cv2-gf-modal-map .leaflet-tile-pane', 1500);
        check('customizer geo-filter modal', tiles, { expectHost: EXPECT.light });
      });
    });
  }

  // #364: the operator's legacy URL must reach a real inset's network
  // requests, not just a resolver assertion. Tiles are intercepted above.
  const legacyUrl = 'https://private.example/tiles/{z}/{x}/{y}.png';
  for (const [label, clientConfig] of [
    ['tiles.light', { tiles: { light: legacyUrl } }],
    ['map.tiles.lightUrl', { map: { tiles: { lightUrl: legacyUrl } } }],
  ]) {
    for (const theme of ['light', 'dark']) {
      await step(`#364 ${label}: node inset uses ${theme === 'light' ? 'legacy URL' : 'unchanged dark provider'}`, async () => {
        await withPage(theme, async (page, tiles) => {
          await page.goto(BASE + '/#/nodes/' + NODE_KEY, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#nodeFullMap .leaflet-tile-pane', { state: 'attached' });
          await tilesLoaded(page, '#nodeFullMap .leaflet-tile-pane', 600);
          check(label, tiles, { expectHost: theme === 'light' ? 'private.example' : EXPECT.dark });
          await checkFilter(page, '#nodeFullMap .leaflet-tile-pane', theme, label);
          if (theme === 'dark') assert(!tiles.some((u) => u.includes('private.example')), 'the legacy LIGHT URL leaked into dark tiles');
        }, { clientConfig });
      });
    }
    await step(`#364 ${label}: explicit OSM selection recovers from failed legacy tiles`, async () => {
      await withPage('light', async (page, tiles) => {
        // Exercise a failed custom provider before switching to the built-in
        // id explicitly. Choosing osm-standard must not be mistaken for an
        // implicit fallback; a subsequent mount must stop using the URL.
        let failedRequests = 0;
        await page.route('https://private.example/**', (route) => {
          failedRequests++;
          return route.fulfill({ status: 503, body: 'synthetic tile failure' });
        });
        await page.goto(BASE + '/#/nodes/' + NODE_KEY, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullMap .leaflet-tile-pane', { state: 'attached' });
        await tilesLoaded(page, '#nodeFullMap .leaflet-tile-pane', 600);
        assert(failedRequests > 0, 'the legacy tile URL never produced a failing network request');
        assert(await page.evaluate(() => window.getTileUrl()) === legacyUrl, 'the failing legacy provider was not active');
        await page.evaluate(() => window.MC_setLightTileProvider('osm-standard'));
        tiles.length = 0;
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullMap .leaflet-tile-pane', { state: 'attached' });
        await tilesLoaded(page, '#nodeFullMap .leaflet-tile-pane', 600);
        check('explicit OSM recovery', tiles, { expectHost: OSM_HOST });
        assert(!tiles.some((u) => u.includes('private.example')), 'legacy URL still masked explicit OSM choice');
        await checkFilter(page, '#nodeFullMap .leaflet-tile-pane', 'light', label);
      }, { clientConfig });
    });
  }

  // #390: the same contract for the DARK legacy override, which stayed
  // masked by the registry default after #366 fixed light. A raw dark
  // tileset must also never be CSS-inverted on top of already being dark —
  // checkFilter() reads the resolved spec, so it asserts exactly that.
  const legacyDarkUrl = 'https://private.example/dark-tiles/{z}/{x}/{y}.png';
  for (const [label, clientConfig] of [
    ['tiles.dark', { tiles: { dark: legacyDarkUrl } }],
    ['map.tiles.darkUrl', { map: { tiles: { darkUrl: legacyDarkUrl } } }],
  ]) {
    for (const theme of ['dark', 'light']) {
      await step(`#390 ${label}: node inset uses ${theme === 'dark' ? 'legacy URL' : 'unchanged light provider'}`, async () => {
        await withPage(theme, async (page, tiles) => {
          await page.goto(BASE + '/#/nodes/' + NODE_KEY, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#nodeFullMap .leaflet-tile-pane', { state: 'attached' });
          await tilesLoaded(page, '#nodeFullMap .leaflet-tile-pane', 600);
          check(label, tiles, { expectHost: theme === 'dark' ? 'private.example' : EXPECT.light });
          await checkFilter(page, '#nodeFullMap .leaflet-tile-pane', theme, label);
          if (theme === 'light') assert(!tiles.some((u) => u.includes('private.example')), 'the legacy DARK URL leaked into light tiles');
        }, { clientConfig });
      });
      await step(`#390 ${label}: /#/map in ${theme} follows the per-theme resolution`, async () => {
        await withPage(theme, async (page, tiles) => {
          await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#leaflet-map .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
          await tilesLoaded(page, '#leaflet-map .leaflet-tile-pane', 1500);
          check(label + ' map', tiles, { expectHost: theme === 'dark' ? 'private.example' : EXPECT.light });
          await checkFilter(page, '#leaflet-map .leaflet-tile-pane', theme, label + ' map');
        }, { clientConfig });
      });
    }
    await step(`#390 ${label}: explicit dark selection recovers from failed legacy tiles`, async () => {
      await withPage('dark', async (page, tiles) => {
        // An explicit choice of the built-in dark id must not be mistaken
        // for an implicit fallback; a subsequent mount stops using the URL.
        let failedRequests = 0;
        await page.route('https://private.example/**', (route) => {
          failedRequests++;
          return route.fulfill({ status: 503, body: 'synthetic tile failure' });
        });
        await page.goto(BASE + '/#/nodes/' + NODE_KEY, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullMap .leaflet-tile-pane', { state: 'attached' });
        await tilesLoaded(page, '#nodeFullMap .leaflet-tile-pane', 600);
        assert(failedRequests > 0, 'the legacy dark tile URL never produced a failing network request');
        assert(await page.evaluate(() => window.getTileUrl()) === legacyDarkUrl, 'the failing legacy provider was not active');
        await page.evaluate(() => window.MC_setDarkTileProvider('osm-dark'));
        tiles.length = 0;
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullMap .leaflet-tile-pane', { state: 'attached' });
        await tilesLoaded(page, '#nodeFullMap .leaflet-tile-pane', 600);
        check('explicit dark recovery', tiles, { expectHost: OSM_HOST });
        assert(!tiles.some((u) => u.includes('private.example')), 'legacy URL still masked the explicit dark choice');
        await checkFilter(page, '#nodeFullMap .leaflet-tile-pane', 'dark', label);
      }, { clientConfig });
    });
  }

  // The standalone geo-filter builder has no provider registry at all; it
  // used to hard-code the CARTO dark template.
  await step('standalone /geofilter-builder.html requests no CARTO tiles', async () => {
    await withPage('dark', async (page, tiles) => {
      await page.goto(BASE + '/geofilter-builder.html', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#map .leaflet-tile-pane', { state: 'attached', timeout: 15000 });
      await tilesLoaded(page, '#map .leaflet-tile-pane', 1500);
      // The builder loads no registry, so it always uses the OSM baseline
      // regardless of how the server is configured.
      check('geofilter-builder', tiles, { expectHost: OSM_HOST });
    });
  });

  await browser.close();
  console.log(`\n#332 no-CARTO E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
