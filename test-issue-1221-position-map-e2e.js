/**
 * #1221 — the Position town opens the Map at the area and the observer, on
 * its own Go server through the #1055 harness (tests/e2e-1055-live.js), over
 * a migrated copy of the fixture seeded with
 * test-fixtures/seed-1221-gps-postnummer.sql (a GPS observer in 8200 Aarhus
 * N, one in Berlin with no postnummer, one #1122 estimate).
 *
 *   1. API: the Aarhus N observer has lat/lon on /api/observers (the detail
 *      sends none, so the Map reads the list) and is in ?postnr=8200.
 *   2. 1280x800 and 375x560 (touch, real taps), light and dark: on the
 *      detail page the Position card's "8200 Aarhus N" is a link
 *      (#/map?postnr=8200&observer=<id>); following it opens the Map with
 *      the 8200 outline drawn and in view, the observer's marker in view and
 *      marked (.map-link-target) with its popup open; Back returns to the
 *      observer page. The slide-over's link does the same (phone). The ≈
 *      estimate keeps its help button, no link.
 *   3. The Observer and Repeater filters off (the Map keeps them for the
 *      session; the observer page is reached in-app), the link still shows
 *      the observer, marked, with its popup.
 *   4. Plain GPS (Berlin, no postnummer): "GPS" links to #/map?observer=<id>
 *      with no area; the map centres on it, popup open.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH, E2E_PORT_BASE.
 *   node test-issue-1221-position-map-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const GPS_IN = '1221c10000000000000000000000000000000000000000000000000000000001';
const GPS_OUT = '1221c20000000000000000000000000000000000000000000000000000000002';
const APPROX = '1221c30000000000000000000000000000000000000000000000000000000003';
const NAME = 'E2E 1221 Aarhus N';
const SEED = 'test-fixtures/seed-1221-gps-postnummer.sql';
const CARD = '[data-testid="obs-detail-position"]';
const LINK = CARD + ' a.obs-position-map-link';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch, storage) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(([t, extra]) => {
    // Once per context: a reload or Back must not reset what the page saved.
    if (sessionStorage.getItem('e2e-1221-init')) return;
    sessionStorage.setItem('e2e-1221-init', '1');
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    for (const k of Object.keys(extra || {})) localStorage.setItem(k, extra[k]);
  }, [theme, storage || {}]);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1221-map-' + name + '.png') });
}

async function follow(page, sel, touch) {
  if (touch) await tapWhenSettled(page, sel);
  else await page.click(sel);
}

// The Map once the link has done its work: the observer's marker marked and
// its popup open. Returns where things are, in the map's own box.
async function mapState(page, wantOutline) {
  await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 20000 });
  await page.waitForSelector('.leaflet-marker-icon.map-link-target', { timeout: 15000 });
  await page.waitForSelector('.leaflet-popup', { timeout: 15000 });
  if (wantOutline) await page.waitForSelector('path.dagi-outline', { timeout: 15000 });
  await page.waitForTimeout(600); // the popup's autopan
  return page.evaluate(() => {
    const box = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    const marked = document.querySelectorAll('.leaflet-marker-icon.map-link-target');
    return {
      hash: location.hash,
      map: box(document.getElementById('leaflet-map')),
      marker: box(marked[0]),
      markedCount: marked.length,
      outline: box(document.querySelector('path.dagi-outline')),
      popup: (document.querySelector('.leaflet-popup') || {}).textContent || '',
    };
  });
}

const inside = (b, m, slack) => b && b.l >= m.l - slack && b.r <= m.r + slack && b.t >= m.t - slack && b.b <= m.b + slack;

function assertArea(s, where) {
  assert.ok(s.marker && s.marker.w > 0, where + ': no marked marker');
  assert.equal(s.markedCount, 1, where + ': one marked marker');
  assert.ok(inside(s.marker, s.map, 0), where + ': the observer marker is outside the map: ' + JSON.stringify(s));
  assert.ok(s.popup.includes(NAME), where + ': the open popup is not the observer\'s: ' + s.popup.slice(0, 120));
}

async function viaDetail(page, base, theme, label, touch) {
  await page.goto(base + '/#/observers/' + GPS_IN);
  await page.waitForSelector(LINK, { timeout: 20000 });
  const link = await page.$eval(LINK, a => ({ href: a.getAttribute('href'), text: a.textContent, label: a.getAttribute('aria-label') }));
  assert.equal(link.href, '#/map?postnr=8200&observer=' + GPS_IN);
  assert.equal(link.text, '8200 Aarhus N');
  assert.ok(/map/i.test(link.label), 'aria-label: ' + link.label);
  const tall = await page.$eval(LINK, a => a.getBoundingClientRect().height);
  assert.ok(tall >= 43.5, 'the link tap area is ' + tall + ' px tall');
  // The tap area does not grow the card: the value's line stays one line
  // of text, well under the 44 px box (a block-level box would push it to
  // 44 px or more).
  const line = await page.$eval(CARD + ' .stat-value', v => v.getBoundingClientRect().height);
  assert.ok(line < tall - 8, 'the Position value grew with the tap area: ' + line + ' px for a ' + tall + ' px link');
  await shot(page, label + '-detail-' + theme);
  await follow(page, LINK, touch);
  await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
  const s = await mapState(page, true);
  const q = new URLSearchParams(s.hash.split('?')[1] || '');
  assert.equal(q.get('postnr'), '8200', s.hash);
  assert.equal(q.get('observer'), GPS_IN, s.hash);
  assertArea(s, label + ' ' + theme);
  // The area is in view: the fit put the whole outline on the map (the
  // popup's autopan may shift it by the popup's height, so a phone allows
  // that much).
  const slack = touch ? 200 : 2;
  assert.ok(s.outline && s.outline.w > 20 && s.outline.h > 20, 'the outline is drawn: ' + JSON.stringify(s.outline));
  assert.ok(inside(s.outline, s.map, slack), label + ': the 8200 outline is not in view: ' + JSON.stringify(s));
  assert.ok(s.outline.w * s.outline.h > 0.05 * s.map.w * s.map.h, label + ': the area is too small to see: ' + JSON.stringify(s));
  await shot(page, label + '-map-' + theme);
  await page.goBack();
  await page.waitForFunction(id => location.hash === '#/observers/' + id, GPS_IN, { timeout: 10000 });
  await page.waitForSelector(LINK, { timeout: 20000 });
  assert.deepEqual(page._errors, []);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1221-map-'));
  console.log('\n=== #1221 Position opens the Map E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    await step('API: the GPS observer has lat/lon on the list (none on the detail) and is in ?postnr=8200', async () => {
      const list = (await (await fetch(srv.base + '/api/observers')).json()).observers;
      const o = list.find(x => x.id === GPS_IN);
      assert.ok(o && o.lat && o.lon, 'no lat/lon on the list');
      assert.deepEqual(o.postnummer, { code: '8200', name: 'Aarhus N' });
      const d = await (await fetch(srv.base + '/api/observers/' + GPS_IN)).json();
      assert.equal(d.lat, null);
      const scoped = (await (await fetch(srv.base + '/api/observers?postnr=8200')).json()).observers;
      assert.ok(scoped.some(x => x.id === GPS_IN));
    });
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': "8200 Aarhus N" opens the Map at 8200 and the observer, popup open; Back returns', async () => {
        const page = await newPage(browser, theme, { width: 1280, height: 800 });
        try { await viaDetail(page, srv.base, theme, 'desktop', false); }
        finally { await page.context().close(); }
      });
    }
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': a real tap opens the Map at 8200 and the observer, popup open; Back returns', async () => {
        const page = await newPage(browser, theme, { width: 375, height: 560 }, true);
        try { await viaDetail(page, srv.base, theme, 'phone', true); }
        finally { await page.context().close(); }
      });
    }
    await step('375x560 touch: the slide-over\'s Position link opens the Map at 8200 and the observer', async () => {
      const page = await newPage(browser, 'light', { width: 375, height: 560 }, true);
      const SLIDE_LINK = '[data-testid="obs-position-detail"] a.obs-position-map-link';
      try {
        await page.goto(srv.base + '/#/observers');
        await page.waitForSelector('#obsTable tbody tr[data-observer-id="' + GPS_IN + '"]', { timeout: 20000 });
        await tapWhenSettled(page, '#obsTable tbody tr[data-observer-id="' + GPS_IN + '"] [data-testid="obs-cell-name"]', { minHeight: 20 });
        await page.waitForSelector(SLIDE_LINK, { timeout: 10000 });
        assert.equal(await page.$eval(SLIDE_LINK, a => a.getAttribute('href')), '#/map?postnr=8200&observer=' + GPS_IN);
        await follow(page, SLIDE_LINK, true);
        await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
        assertArea(await mapState(page, true), 'slide-over');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
    await step('the estimate keeps its help button: no map link', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try {
        await page.goto(srv.base + '/#/observers/' + APPROX);
        await page.waitForSelector(CARD + ' .obs-position', { timeout: 20000 });
        assert.equal(await page.$$eval(CARD + ' a.obs-position-map-link', a => a.length), 0);
        assert.equal(await page.$$eval(CARD + ' .obs-position button', b => b.length), 1);
      } finally { await page.context().close(); }
    });
    await step('Observer and Repeater filters off: the link still shows the observer, marked, popup open', async () => {
      const page = await newPage(browser, 'dark', { width: 1280, height: 800 });
      try {
        await page.goto(srv.base + '/#/map');
        await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 20000 });
        await page.waitForSelector('#mcRoleChecks input[data-role="observer"]', { timeout: 10000 });
        for (const role of ['observer', 'repeater']) {
          await page.evaluate(r => { const cb = document.querySelector('#mcRoleChecks input[data-role="' + r + '"]'); if (cb.checked) cb.click(); }, role);
        }
        await page.goto(srv.base + '/#/observers/' + GPS_IN);
        await page.waitForSelector(LINK, { timeout: 20000 });
        await follow(page, LINK, false);
        const s = await mapState(page, true);
        const off = await page.$$eval('#mcRoleChecks input[data-role="observer"], #mcRoleChecks input[data-role="repeater"]', cbs => cbs.map(c => c.checked));
        assert.deepEqual(off, [false, false], 'the filters are not off on the Map: ' + JSON.stringify(off));
        assertArea(s, 'filters off');
        await shot(page, 'filters-off-dark');
      } finally { await page.context().close(); }
    });
    await step('plain GPS (Berlin): "GPS" opens the Map at the observer, no area', async () => {
      const page = await newPage(browser, 'light', { width: 375, height: 560 }, true);
      try {
        await page.goto(srv.base + '/#/observers/' + GPS_OUT);
        await page.waitForSelector(LINK, { timeout: 20000 });
        assert.equal(await page.$eval(LINK, a => a.getAttribute('href')), '#/map?observer=' + GPS_OUT);
        assert.equal(await page.$eval(LINK, a => a.textContent), 'GPS');
        await follow(page, LINK, true);
        await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
        const s = await mapState(page, false);
        assert.ok(!/postnr=/.test(s.hash), s.hash);
        assert.equal(s.outline, null, 'an area outline was drawn');
        assert.ok(s.marker && inside(s.marker, s.map, 0), 'Berlin marker not in view: ' + JSON.stringify(s));
        assert.ok(s.popup.includes('E2E 1221 Berlin'), s.popup.slice(0, 120));
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
