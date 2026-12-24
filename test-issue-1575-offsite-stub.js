#!/usr/bin/env node
'use strict';
/* #1575: E2E suites that open a map must not load anything from the internet.
 *
 * 1. tests/e2e-offsite-stub.js: OFFSITE matches every http(s) host but the
 *    loopback ones, stubOffsite answers those with a 1x1 PNG, and
 *    installOffsiteStub puts that stub on every context a launched browser
 *    opens (newContext, newPage, launchPersistentContext); with
 *    { httpCache: true } it adds no route but a Chromium resolver rule.
 * 2. Every suite that the #1575 audit saw asking another host for something
 *    calls installOffsiteStub at the top, before it can launch a browser;
 *    the suites that had their own copy of the stub no longer do.
 *    That no request then leaves the machine is shown by running the suites
 *    with every other host held open (PR evidence), not here.
 *
 * Plain node, no server.
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { OFFSITE, NO_OTHER_HOSTS, stubOffsite, installOffsiteStub } = require('./tests/e2e-offsite-stub');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + e.message); }
}

// Suites that had their own copy of the offsite stub, now the shared one.
const MOVED = [
  'test-1038-growth-card-e2e.js',
  'test-1038-timelapse-e2e.js',
  'test-1460-timelapse-settings-e2e.js',
  'test-1471-timemachine-download-phone-e2e.js',
  'test-issue-1030-m2-area-card-e2e.js',
  'test-issue-1030-m4-postnummer-preview-e2e.js',
  'test-issue-1160-live-map-size-e2e.js',
  'test-issue-812-m4-packet-share-e2e.js',
];

// Suites that fetched base-map tiles from the internet: found by running the
// whole E2E manifest with every browser request outside loopback logged
// (#1575; all of them asked *.tile.openstreetmap.org and nothing else).
const REACHED_OUT = [
  'test-1018-advert-auto-approve-e2e.js',
  'test-1018-m2a-links-e2e.js',
  'test-1018-m2d-clear-only-e2e.js',
  'test-1018-m2d-station-e2e.js',
  'test-1033-live-feed-hover-e2e.js',
  'test-1038-map-timemachine-e2e.js',
  'test-1040-kiosk-area-e2e.js',
  'test-1055-live-credit-fullscreen-e2e.js',
  'test-1110-live-filter.js',
  'test-1111-lifted-badge-e2e.js',
  'test-1111-propagation-tab-e2e.js',
  'test-1127-owner-badge-e2e.js',
  'test-1150-installations-e2e.js',
  'test-1306-claim-stepper-e2e.js',
  'test-1306-completeness-e2e.js',
  'test-1306-owner-edit-e2e.js',
  'test-1306-station-card-e2e.js',
  'test-1340-node-replacement-e2e.js',
  'test-1417-milestone-followups-e2e.js',
  'test-1525-propagation-over-limit-e2e.js',
  'test-880-m3-follow-customizer-e2e.js',
  'test-881-live-moments-e2e.js',
  'test-881-m3-moments-customizer-e2e.js',
  'test-882-m2-scope-customizer-e2e.js',
  'test-883-kiosk-a11y-e2e.js',
  'test-883-kiosk-e2e.js',
  'test-883-kiosk-reload-e2e.js',
  'test-883-kiosk-soak-e2e.js',
  'test-883-live-teardown-e2e.js',
  'test-940-moments-drawer-rows-e2e.js',
  'test-943-live-feed-items-e2e.js',
  'test-958-movable-moments-e2e.js',
  'test-968-kiosk-customizer-e2e.js',
  'test-968-kiosk-preset-e2e.js',
  'test-969-operator-defaults-e2e.js',
  'test-984-live-affinity-poller-e2e.js',
  'test-998-live-tv-mode-e2e.js',
  'test-antenna-claims-e2e.js',
  'test-audio-lab-1297-e2e.js',
  'test-audio-live-1297-e2e.js',
  'test-bottom-nav-1061-e2e.js',
  'test-drag-manager-e2e.js',
  'test-e2e-532-route-hop-count.js',
  'test-e2e-563-route-titles.js',
  'test-e2e-playwright.js',
  'test-gestures-1062-e2e.js',
  'test-home-coverage-e2e.js',
  'test-issue-1002-density-e2e.js',
  'test-issue-1002-m3-dagi-choropleth-e2e.js',
  'test-issue-1017-m2-e2e.js',
  'test-issue-1017-m6-photo-e2e.js',
  'test-issue-1017-m6-photo-ui-e2e.js',
  'test-issue-1017-node-rerender-e2e.js',
  'test-issue-1017-station-block-e2e.js',
  'test-issue-1023-m2-hidden-hops-e2e.js',
  'test-issue-1023-m3-hidden-aggregates-e2e.js',
  'test-issue-1030-m1-area-share-e2e.js',
  'test-issue-1030-m3-share-button-e2e.js',
  'test-issue-1033-distance-km-e2e.js',
  'test-issue-1033-e-e2e.js',
  'test-issue-1033-phone-polish-e2e.js',
  'test-issue-1034-m2-gaps-e2e.js',
  'test-issue-1035-m2-node-scope-check-e2e.js',
  'test-issue-1042-m3-digest-page-e2e.js',
  'test-issue-1055-live-panel-e2e.js',
  'test-issue-1055-m2-live-dagi-e2e.js',
  'test-issue-1055-m3-area-rule-e2e.js',
  'test-issue-1076-recommended-adverts-e2e.js',
  'test-issue-1106-section-deeplink-e2e.js',
  'test-issue-1109-hamburger-dropdown-visible-e2e.js',
  'test-issue-1122-observer-approx-e2e.js',
  'test-issue-1122-observer-setting-e2e.js',
  'test-issue-1136-live-region-e2e.js',
  'test-issue-1145-owner-photo-e2e.js',
  'test-issue-1146-m2-share-card-e2e.js',
  'test-issue-1146-path-link-contrast-e2e.js',
  'test-issue-1147-section-order-e2e.js',
  'test-issue-1151-orphan-separators-e2e.js',
  'test-issue-1197-map-overlay-e2e.js',
  'test-issue-1197-placement-list-e2e.js',
  'test-issue-1204-live-panel-structure-e2e.js',
  'test-issue-1205-live-controls-anchor-e2e.js',
  'test-issue-1206-resize-observer-leak-e2e.js',
  'test-issue-1206-vcr-overlap-e2e.js',
  'test-issue-1221-position-map-e2e.js',
  'test-issue-123-map-lifecycle-e2e.js',
  'test-issue-1230-dagi-card-lists-e2e.js',
  'test-issue-1232-live-my-packets-e2e.js',
  'test-issue-1234-live-chrome-pass2-e2e.js',
  'test-issue-1236-map-mobile-e2e.js',
  'test-issue-1244-live-vcr-row-hints-e2e.js',
  'test-issue-1248-boot-theme-refresh-e2e.js',
  'test-issue-125-live-toggles-early-e2e.js',
  'test-issue-1273-qr-overlay-height-e2e.js',
  'test-issue-1274-legend-coverage-e2e.js',
  'test-issue-1279-legend-p2-e2e.js',
  'test-issue-1300-1302-battery-e2e.js',
  'test-issue-1303-m5-owned-e2e.js',
  'test-issue-1304-photos-e2e.js',
  'test-issue-1329-map-controls-accordion-e2e.js',
  'test-issue-1340-neighbor-list-e2e.js',
  'test-issue-1374-route-map-a11y-e2e.js',
  'test-issue-1390-node-theme-refresh-e2e.js',
  'test-issue-1502-live-replay-pages-e2e.js',
  'test-issue-1510-live-nav-pin-e2e.js',
  'test-issue-1567-corner-clears-drag-e2e.js',
  'test-issue-1599-replay-freeze-e2e.js',
  'test-issue-1630-reach-mobile-e2e.js',
  'test-issue-1648-m2-icons-e2e.js',
  'test-issue-1648-m3-icons-e2e.js',
  'test-issue-1648-m4-icons-e2e.js',
  'test-issue-1648-m5-icons-e2e.js',
  'test-issue-1799-label-vocab-e2e.js',
  'test-issue-1833-legend-toggle-clickable-e2e.js',
  'test-issue-220-live-filter-readiness-e2e.js',
  'test-issue-254-affinity-toggle-mobile-aria-e2e.js',
  'test-issue-353-path-hash-warn-e2e.js',
  'test-issue-428-live-listener-leak-e2e.js',
  'test-issue-521-nodes-url-race-e2e.js',
  'test-issue-531-region-url-e2e.js',
  'test-issue-598-hop-path-inference-e2e.js',
  'test-issue-620-region-dropdown-viewport-e2e.js',
  'test-issue-664-live-gear-mobile-e2e.js',
  'test-issue-666-live-gear-landscape-e2e.js',
  'test-issue-667-live-panel-overflow-e2e.js',
  'test-issue-670-live-feed-capped-e2e.js',
  'test-issue-671-live-typeahead-capped-e2e.js',
  'test-issue-672-live-landscape-scroll-box-e2e.js',
  'test-issue-673-map-hide-inferred-e2e.js',
  'test-issue-674-1byte-hop-modes-e2e.js',
  'test-issue-740-dagi-map-popover-e2e.js',
  'test-issue-740-fit-area-links-e2e.js',
  'test-issue-740-m3a-dagi-filter-e2e.js',
  'test-issue-740-m3b-boundary-layer-e2e.js',
  'test-issue-740-m3b-dagi-packets-map-e2e.js',
  'test-issue-740-m3d-dagi-customizer-e2e.js',
  'test-issue-740-node-place-e2e.js',
  'test-issue-76-heard-by-e2e.js',
  'test-issue-789-m3-e2e.js',
  'test-issue-807-map-hash-size-unknown-e2e.js',
  'test-issue-811-m4-node-share-e2e.js',
  'test-issue-839-live-teardown-e2e.js',
  'test-issue-848-node-last-advert-e2e.js',
  'test-issue-875-legend-toggle-e2e.js',
  'test-issue-880-live-follow-e2e.js',
  'test-issue-894-pill-no-overlay-e2e.js',
  'test-issue-898-m2-e2e.js',
  'test-issue-911-gesture-hints-non-blocking-e2e.js',
  'test-issue-912-live-1byte-hops-e2e.js',
  'test-issue-912-m2-1byte-operator-default-e2e.js',
  'test-issue-914-heat-palette-e2e.js',
  'test-issue-929-route-heat-layer-e2e.js',
  'test-issue-930-phone-tap-targets-e2e.js',
  'test-issue-935-map-controls-bottom-nav-e2e.js',
  'test-issue-972-live-clickable-paths-bounded-e2e.js',
  'test-issue-978-view-path-recovery-e2e.js',
  'test-issue-979-node-page-e2e.js',
  'test-issue-996-role-pill-counts-e2e.js',
  'test-live-dedup.js',
  'test-live-fullscreen-1572-e2e.js',
  'test-live-heard-filter-e2e.js',
  'test-live-layout-1178-1179-e2e.js',
  'test-live-mql-leak-1180-e2e.js',
  'test-live-multibyte-only-e2e.js',
  'test-live-pulse-ring-weight-e2e.js',
  'test-live-scope-color-e2e.js',
  'test-map-modal-fluid-e2e.js',
  'test-map-nodes-pagination-e2e.js',
  'test-nav-drawer-1064-e2e.js',
  'test-nav-fluid-1055-e2e.js',
  'test-nav-priority-1391-e2e.js',
  'test-nav-stats-throttle-491-e2e.js',
  'test-node-reach-429-e2e.js',
  'test-node-reach-e2e.js',
  'test-node-remote-e2e.js',
  'test-node-telemetry-e2e.js',
  'test-node-telemetry-view-e2e.js',
  'test-nodes-theme-refresh-hash-e2e.js',
  'test-path-inspector-e2e.js',
  'test-phone-polish-d1-theme-scroll-e2e.js',
  'test-phone-polish-d3-tap-targets-e2e.js',
  'test-pr-1490-live-map-gpu-animations-e2e.js',
  'test-rc4-qa-touch-targets-e2e.js',
  'test-reach-rank-e2e.js',
  'test-regions-map-e2e.js',
  'test-seasonal-overlay-e2e.js',
  'test-show-neighbors.js',
  'test-touch-gestures-coverage-e2e.js',
  'test-xss-333-pages-e2e.js',
  'test-xss-368-home-links-e2e.js',
];

// Suites that check the browser's HTTP cache (reload from cache or 304, one
// request per image): they take the no-route mode.
const HTTP_CACHE = [
  'test-issue-1017-m6-photo-e2e.js',
  'test-issue-740-m3b-boundary-layer-e2e.js',
];

(async () => {
  console.log('#1575 shared offsite stub');

  await test('OFFSITE matches tile and other internet hosts', () => {
    for (const u of [
      'https://a.tile.openstreetmap.org/9/273/159.png',
      'https://basemaps.cartocdn.com/dark_all/1/0/0.png',
      'http://server.arcgisonline.com/x',
      'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
      'HTTPS://API.DATAFORSYNINGEN.DK/x',
    ]) assert.ok(OFFSITE.test(u), u);
  });

  await test('OFFSITE leaves the server under test alone (localhost, 127.0.0.1, [::1])', () => {
    for (const u of [
      'http://localhost:13581/#/live',
      'http://localhost/api/nodes',
      'http://127.0.0.1:18000/api/stats',
      'http://[::1]:17581/',
      'https://localhost:8443/',
    ]) assert.ok(!OFFSITE.test(u), u);
  });

  await test('OFFSITE ignores non-http schemes (data:, blob:, ws:)', () => {
    for (const u of ['data:image/png;base64,AA', 'blob:http://localhost/x', 'ws://example.org/ws']) assert.ok(!OFFSITE.test(u), u);
  });

  await test('stubOffsite routes OFFSITE to a 1x1 PNG tile', async () => {
    const routes = [];
    await stubOffsite({ route: async (pattern, handler) => { routes.push({ pattern, handler }); } });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].pattern, OFFSITE);
    const fulfilled = [];
    await routes[0].handler({ fulfill: async (r) => { fulfilled.push(r); } });
    assert.equal(fulfilled.length, 1);
    assert.equal(fulfilled[0].status, 200);
    assert.equal(fulfilled[0].contentType, 'image/png');
    assert.deepEqual([...fulfilled[0].body.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  });

  // A fake Playwright: contexts record the routes put on them.
  function fakePlaywright() {
    const made = [];
    const context = () => { const c = { routes: [], route: async (p, h) => { c.routes.push({ p, h }); } }; made.push(c); return c; };
    const browserType = () => ({
      launches: [],
      launch: async function (options) {
        this.launches.push(options);
        const b = {
          newContext: async () => context(),
          // Playwright's own newPage opens its context through this.newContext.
          newPage: async function () { const c = await this.newContext(); return { context: () => c }; },
        };
        return b;
      },
      launchPersistentContext: async function (dir, options) { this.launches.push(options); return context(); },
    });
    return { made, pw: { chromium: browserType(), webkit: browserType() } };
  }

  await test('installOffsiteStub stubs every context: newContext, newPage, launchPersistentContext', async () => {
    const { made, pw } = fakePlaywright();
    const blink = pw.chromium; // a fake browser type, not a launch (test-test-all.js)
    installOffsiteStub(undefined, pw);
    const browser = await blink.launch({ headless: true });
    await browser.newContext({ viewport: { width: 375, height: 560 } });
    await browser.newPage();
    await pw.webkit.launchPersistentContext('/tmp/x', {});
    assert.equal(made.length, 3);
    for (const c of made) {
      assert.equal(c.routes.length, 1, 'one stub route per context, not two');
      assert.equal(c.routes[0].p, OFFSITE);
    }
  });

  await test('installOffsiteStub twice wraps launch once', async () => {
    const { made, pw } = fakePlaywright();
    const blink = pw.chromium; // a fake browser type, not a launch (test-test-all.js)
    installOffsiteStub(undefined, pw);
    installOffsiteStub(undefined, pw);
    await (await blink.launch()).newContext();
    assert.equal(made[0].routes.length, 1);
  });

  await test('installOffsiteStub({ httpCache: true }) adds no route, only the resolver rule', async () => {
    const { made, pw } = fakePlaywright();
    const blink = pw.chromium; // a fake browser type, not a launch (test-test-all.js)
    installOffsiteStub({ httpCache: true }, pw);
    const browser = await blink.launch({ headless: true, args: ['--mute-audio'] });
    await browser.newContext();
    await browser.newPage();
    await blink.launchPersistentContext('/tmp/x', {});
    assert.deepEqual(blink.launches[0], { headless: true, args: ['--mute-audio', NO_OTHER_HOSTS] });
    assert.deepEqual(blink.launches[1], { args: [NO_OTHER_HOSTS] });
    for (const c of made) assert.equal(c.routes.length, 0, 'a route turns the HTTP cache off');
    assert.equal(NO_OTHER_HOSTS, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1');
  });

  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'scripts/e2e-shards.json'), 'utf8'));
  const inManifest = new Set(manifest.suites.map((s) => s.file));
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const INSTALL = /^require\('\.\/tests\/e2e-offsite-stub'\)\.installOffsiteStub\((\{ httpCache: true \})?\);/m;

  await test('the two lists do not overlap and are sorted', () => {
    for (const list of [MOVED, REACHED_OUT]) assert.deepEqual(list, [...list].sort());
    const overlap = MOVED.filter((f) => REACHED_OUT.includes(f));
    assert.deepEqual(overlap, []);
  });

  for (const file of [...MOVED, ...REACHED_OUT]) {
    await test(`${file} installs the shared stub at the top`, () => {
      assert.ok(inManifest.has(file), 'not in scripts/e2e-shards.json');
      const src = stripComments(fs.readFileSync(path.join(__dirname, file), 'utf8'));
      const at = src.search(INSTALL);
      assert.ok(at >= 0, 'no top-level installOffsiteStub() call');
      const launch = src.search(/\.launch(PersistentContext)?\(/);
      assert.ok(launch < 0 || at < launch, 'installOffsiteStub() comes after a browser launch');
      const cacheMode = /installOffsiteStub\(\{ httpCache: true \}\)/.test(src);
      assert.equal(cacheMode, HTTP_CACHE.includes(file), cacheMode ? 'httpCache mode in a suite that does not check the HTTP cache' : 'checks the HTTP cache but routes (Playwright then turns the cache off)');
      if (MOVED.includes(file)) assert.doesNotMatch(src, /\(\?!localhost/, 'still has its own copy of the offsite stub');
    });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
