/**
 * #1221 — the Position town opens the Map at the area and the observer, on
 * its own Go server through the #1055 harness (tests/e2e-1055-live.js), over
 * a migrated copy of the fixture seeded with
 * test-fixtures/seed-1221-gps-postnummer.sql (a GPS observer in 8200 Aarhus
 * N, one in Berlin with no postnummer, one #1122 estimate) and
 * test-fixtures/seed-1221-position-map.sql (a repeater 15 m from the Aarhus
 * N observer, so clustering would take the observer in), with one test
 * Area AARHUS.
 *
 *   1. API: the Aarhus N observer has lat/lon on /api/observers (the detail
 *      sends none, so the Map reads the list) and is in ?postnr=8200.
 *   2. 1280x800 and 375x560 (touch, real taps), light and dark: on the
 *      detail page the Position card's "8200 Aarhus N" is a link
 *      (#/map?observer=<id>&showpostnr=8200); following it opens the Map
 *      with the 8200 outline drawn and in view, the observer's marker in
 *      view, unclustered and marked (.map-link-target) and its popup open
 *      above the area, not over it (review F2); nothing is selected, saved
 *      or scoped (F5); Back returns to the observer page. The slide-over's
 *      link does the same (phone) and does not reach into the Region row
 *      above it (F3). The ≈ estimate keeps its help button, no link.
 *   3. The Observer and Repeater filters off (the Map keeps them for the
 *      session; the observer page is reached in-app), the link still shows
 *      the observer, marked, with its popup.
 *   4. Plain GPS (Berlin, no postnummer): "GPS" links to #/map?observer=<id>
 *      with no area; the map centres on it, popup open.
 *   5. Review F1/F4/F5: a saved DAGI choice of 8000 stays selected and saved
 *      and keeps the node scope (the observer comes from the unscoped list);
 *      a saved Area keeps its slot and the link's outline is still drawn;
 *      the polygons held back 3 s are still fitted; the focus runs once (a
 *      pan, then a Last heard reload, keeps the view).
 *   6. Review r2: the shown outline is dashed in --geo-show-color, and the
 *      selected one stays solid --geo-filter-color (R4); a real tap on the
 *      marked marker opens its full popup and removes the link popup and
 *      its leader (R3).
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
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const GPS_IN = '1221c10000000000000000000000000000000000000000000000000000000001';
const GPS_OUT = '1221c20000000000000000000000000000000000000000000000000000000002';
const APPROX = '1221c30000000000000000000000000000000000000000000000000000000003';
const NAME = 'E2E 1221 Aarhus N';
const SEED = ['test-fixtures/seed-1221-gps-postnummer.sql', 'test-fixtures/seed-1221-position-map.sql'];
const AREAS = { AARHUS: { label: 'Aarhus test area', latMin: 56.0, latMax: 56.3, lonMin: 10.0, lonMax: 10.4 } };
const HREF = '#/map?observer=' + GPS_IN + '&showpostnr=8200';
const DAGI_KEY = 'meshcore-dagi-filter';
const AREA_KEY = 'meshcore-area-filter';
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
  // The node list requests (the map's and the lists'), for the scope.
  page._nodeReqs = [];
  page.on('request', r => { const u = new URL(r.url()); if (u.pathname === '/api/nodes') page._nodeReqs.push(u.searchParams); });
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
  if (wantOutline) await page.waitForSelector('path.dagi-outline-link', { timeout: 15000 });
  await page.waitForTimeout(600);
  return page.evaluate(() => {
    const box = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    const marked = document.querySelectorAll('.leaflet-marker-icon.map-link-target');
    return {
      hash: location.hash,
      map: box(document.getElementById('leaflet-map')),
      marker: box(marked[0]),
      markedCount: marked.length,
      outline: box(document.querySelector('path.dagi-outline-link')),
      slotOutline: box(document.querySelector('path.dagi-outline:not(.dagi-outline-link)')),
      leader: box(document.querySelector('path.map-link-leader')),
      popupBox: box(document.querySelector('.leaflet-popup')),
      popups: document.querySelectorAll('.leaflet-popup').length,
      popup: (document.querySelector('.leaflet-popup') || {}).textContent || '',
      clustered: !!document.querySelector('.leaflet-marker-icon.map-link-target.marker-cluster'),
      dagi: window.DagiFilter ? window.DagiFilter.getSelected() : 'no DagiFilter',
      dagiSaved: localStorage.getItem('meshcore-dagi-filter'),
      areaSaved: localStorage.getItem('meshcore-area-filter'),
      // Review r2 R4: how each outline is drawn, and the two tokens resolved
      // to rgb() the way the computed stroke is.
      outlineStyle: strokeOf(document.querySelector('path.dagi-outline-link')),
      slotStyle: strokeOf(document.querySelector('path.dagi-outline:not(.dagi-outline-link)')),
      showColor: tokenColor('--geo-show-color'),
      filterColor: tokenColor('--geo-filter-color'),
    };
    function strokeOf(el) {
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { stroke: cs.stroke, dash: cs.strokeDasharray };
    }
    function tokenColor(name) {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      if (!v) return '';
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }
  });
}

// Review r2 R4: the shown area is drawn dashed in its own colour
// (--geo-show-color), apart from a selected area's solid --geo-filter-color.
function assertShowStyle(s, where) {
  assert.ok(s.showColor, where + ': --geo-show-color is not defined');
  assert.notEqual(s.showColor, s.filterColor, where + ': the shown and selected colours are the same');
  assert.ok(s.outlineStyle, where + ': no link outline');
  assert.equal(s.outlineStyle.stroke, s.showColor, where + ': the link outline is not --geo-show-color: ' + JSON.stringify(s.outlineStyle));
  assert.ok(s.outlineStyle.dash && s.outlineStyle.dash !== 'none', where + ': the link outline is not dashed: ' + JSON.stringify(s.outlineStyle));
}

const inside = (b, m, slack) => b && b.l >= m.l - slack && b.r <= m.r + slack && b.t >= m.t - slack && b.b <= m.b + slack;
const overlap = (a, b) => !!(a && b) && a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1;

// Review F2: the whole area is in view and the popup is outside it (above
// it, with its leader down to the marker), inside the map, and not over
// the marker.
function assertAreaView(s, where) {
  assert.ok(s.outline && s.outline.w > 20 && s.outline.h > 20, where + ': the outline is drawn: ' + JSON.stringify(s.outline));
  assert.ok(inside(s.outline, s.map, 2), where + ': the 8200 outline is not in view: ' + JSON.stringify(s));
  assert.ok(s.outline.w * s.outline.h > 0.05 * s.map.w * s.map.h, where + ': the area is too small to see: ' + JSON.stringify(s));
  assert.equal(s.popups, 1, where + ': one popup');
  assert.ok(!overlap(s.popupBox, s.outline), where + ': the popup covers the area outline: ' + JSON.stringify({ popup: s.popupBox, outline: s.outline }));
  assert.ok(inside(s.popupBox, s.map, 1), where + ': the popup is not inside the map: ' + JSON.stringify({ popup: s.popupBox, map: s.map }));
  assert.ok(!overlap(s.popupBox, s.marker), where + ': the popup covers the marker');
  assert.ok(s.leader && s.leader.h > 4, where + ': no leader from the popup to the marker: ' + JSON.stringify(s.leader));
  assertShowStyle(s, where);
}

// Review F5: the link selected, saved and scoped nothing; `saved` is the
// viewer's own DAGI choice before the tap (or null), which stays.
function assertShowOnly(page, s, saved, where) {
  const q = new URLSearchParams(s.hash.split('?')[1] || '');
  assert.notEqual(q.get('postnr'), '8200', where + ': the link selected 8200: ' + s.hash);
  assert.equal(s.dagiSaved, saved ? JSON.stringify(saved) : null, where + ': the saved DAGI choice changed');
  assert.deepEqual(s.dagi, saved, where + ': the DAGI selection changed');
  const scoped = page._nodeReqs.map(p => p.get('postnr'));
  assert.ok(page._nodeReqs.length > 0, where + ': no node list request');
  assert.ok(scoped.every(v => v === (saved ? saved.code : null)), where + ': the node scope changed: ' + JSON.stringify(scoped));
}

function assertArea(s, where) {
  assert.ok(s.marker && s.marker.w > 0, where + ': no marked marker');
  assert.equal(s.markedCount, 1, where + ': one marked marker');
  assert.ok(inside(s.marker, s.map, 0), where + ': the observer marker is outside the map: ' + JSON.stringify(s));
  assert.ok(s.popup.includes(NAME), where + ': the open popup is not the observer\'s: ' + s.popup.slice(0, 120));
  assert.ok(!s.clustered, where + ': the linked observer is in a cluster');
}

async function viaDetail(page, base, theme, label, touch) {
  await page.goto(base + '/#/observers/' + GPS_IN);
  await page.waitForSelector(LINK, { timeout: 20000 });
  const link = await page.$eval(LINK, a => ({ href: a.getAttribute('href'), text: a.textContent, label: a.getAttribute('aria-label') }));
  assert.equal(link.href, HREF);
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
  assert.equal(q.get('showpostnr'), '8200', s.hash);
  assert.equal(q.get('observer'), GPS_IN, s.hash);
  assertArea(s, label + ' ' + theme);
  assertAreaView(s, label + ' ' + theme);
  assertShowOnly(page, s, null, label + ' ' + theme);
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
  const srv = await startServer(serverBin, dir, AREAS, SEED);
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
        assert.equal(await page.$eval(SLIDE_LINK, a => a.getAttribute('href')), HREF);
        // Review F3: the 44 px tap box stays out of the Region row above.
        const rows = await page.$eval(SLIDE_LINK, a => {
          const dd = a.closest('dd');
          const prev = dd.previousElementSibling && dd.previousElementSibling.previousElementSibling; // the Region <dd>
          const box = el => { const r = el.getBoundingClientRect(); return { t: r.top, b: r.bottom, h: r.height }; };
          return { link: box(a), prev: box(prev), prevLabel: dd.previousElementSibling.previousElementSibling.previousElementSibling.textContent };
        });
        assert.equal(rows.prevLabel, 'Region', JSON.stringify(rows));
        assert.ok(rows.link.h >= 43.5, 'the slide-over link is ' + rows.link.h + ' px tall');
        assert.ok(rows.link.t >= rows.prev.b, 'the link reaches into the Region row: ' + JSON.stringify(rows));
        // Every point of the Region row is the Region row's, not the link.
        const hits = await page.$eval(SLIDE_LINK, a => {
          const prev = a.closest('dd').previousElementSibling.previousElementSibling;
          const r = prev.getBoundingClientRect();
          const out = [];
          for (let i = 0; i < 10; i++) {
            const el = document.elementFromPoint(r.left + 4 + (i % 5) * 12, r.top + 1 + Math.floor(i / 5) * (r.height - 2));
            out.push(!!(el && el.closest('a.obs-position-map-link')));
          }
          return out;
        });
        assert.ok(hits.every(h => !h), 'Region-row points that open the Map: ' + JSON.stringify(hits));
        await follow(page, SLIDE_LINK, true);
        await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
        const s = await mapState(page, true);
        assertArea(s, 'slide-over');
        assertAreaView(s, 'slide-over');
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
    await step('F5: a saved choice of 8000 stays selected, saved and scoping; the link only shows 8200', async () => {
      const saved = { param: 'postnr', code: '8000' };
      const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, { [DAGI_KEY]: JSON.stringify(saved) });
      try {
        await page.goto(srv.base + '/#/observers/' + GPS_IN);
        await page.waitForSelector(LINK, { timeout: 20000 });
        page._nodeReqs.length = 0;
        await follow(page, LINK, false);
        await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
        const s = await mapState(page, true);
        // The 8000-scoped observer list leaves the 8200 observer out: it
        // comes from the unscoped one.
        assertArea(s, 'saved 8000');
        assertAreaView(s, 'saved 8000');
        assertShowOnly(page, s, saved, 'saved 8000');
        assert.ok(s.slotOutline, 'the saved choice\'s own outline is drawn too');
        // Review r2 R4: the two outlines are told apart; the selected one is
        // drawn as before (solid, --geo-filter-color).
        assert.equal(s.slotStyle.stroke, s.filterColor, 'the selected outline changed colour: ' + JSON.stringify(s.slotStyle));
        assert.equal(s.slotStyle.dash, 'none', 'the selected outline is dashed: ' + JSON.stringify(s.slotStyle));
        assert.notEqual(s.outlineStyle.stroke, s.slotStyle.stroke, 'both outlines are the same colour');
        await shot(page, 'saved-8000');
        // The lists: the Nodes list is still scoped to 8000, not 8200.
        page._nodeReqs.length = 0;
        const listed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/nodes', { timeout: 20000 });
        await page.goto(srv.base + '/#/nodes');
        await listed;
        const after = await page.evaluate(k => [localStorage.getItem(k), window.DagiFilter.getSelected()], DAGI_KEY);
        assert.deepEqual(after, [JSON.stringify(saved), saved]);
        assert.ok(page._nodeReqs.every(q => q.get('postnr') === '8000'), 'the Nodes list scope: ' + JSON.stringify(page._nodeReqs.map(q => q.get('postnr'))));
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
    await step('F4: a saved Area keeps its slot and the link\'s 8200 outline is still drawn and fitted', async () => {
      const page = await newPage(browser, 'dark', { width: 375, height: 560 }, true, { [AREA_KEY]: 'AARHUS' });
      try {
        await page.goto(srv.base + '/#/observers/' + GPS_IN);
        await page.waitForSelector(LINK, { timeout: 20000 });
        await follow(page, LINK, true);
        await page.waitForFunction(() => location.hash.startsWith('#/map'), null, { timeout: 10000 });
        const s = await mapState(page, true);
        assertArea(s, 'saved Area');
        assertAreaView(s, 'saved Area');
        assert.equal(s.areaSaved, 'AARHUS', 'the saved Area changed');
        assert.equal(s.slotOutline, null, 'the Area keeps the slot: no selected DAGI outline');
        await shot(page, 'saved-area-dark');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
    await step('F2: a tap on the marker opens its full popup and removes the link popup and its leader', async () => {
      const page = await newPage(browser, 'dark', { width: 375, height: 560 }, true);
      try {
        await page.goto(srv.base + '/' + HREF);
        const s = await mapState(page, true);
        assert.ok(s.leader, 'no leader before the tap');
        assert.equal(await page.$$eval('.leaflet-popup.map-link-popup', p => p.length), 1, 'the link popup is not open');
        await tapWhenSettled(page, '.leaflet-marker-icon.map-link-target', { minHeight: 10 });
        await page.waitForFunction(() => !document.querySelector('.leaflet-popup.map-link-popup') && document.querySelectorAll('.leaflet-popup').length === 1, null, { timeout: 10000 });
        await page.waitForTimeout(300);
        const after = await page.evaluate(() => ({
          leaders: document.querySelectorAll('path.map-link-leader').length,
          popups: document.querySelectorAll('.leaflet-popup').length,
          text: (document.querySelector('.leaflet-popup') || {}).textContent || '',
        }));
        assert.equal(after.leaders, 0, 'the link popup\'s leader stayed: ' + JSON.stringify(after));
        assert.equal(after.popups, 1, 'one popup: ' + JSON.stringify(after));
        assert.ok(after.text.includes(NAME), 'the full popup is not the observer\'s: ' + after.text.slice(0, 120));
        assert.ok(after.text.length > s.popup.length, 'the popup is not the full one: ' + after.text.slice(0, 120));
        await shot(page, 'marker-tap-dark');
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
    await step('F1: the polygons held back 3 s: the fit waits for the outline', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try {
        await page.route('**/api/config/dagi/polygons*', async route => {
          await new Promise(r => setTimeout(r, 3000));
          await route.continue();
        });
        await page.goto(srv.base + '/#/observers/' + GPS_IN);
        await page.waitForSelector(LINK, { timeout: 20000 });
        await follow(page, LINK, false);
        const s = await mapState(page, true);
        assertArea(s, 'held polygons');
        assertAreaView(s, 'held polygons');
      } finally { await page.context().close(); }
    });
    await step('F1: the focus runs once: a pan, then a Last heard reload, keeps the view', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try {
        await page.goto(srv.base + '/' + HREF);
        await mapState(page, true);
        const m = await page.$eval('#leaflet-map', el => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.75 }; });
        const before = await page.evaluate(() => localStorage.getItem('map-view'));
        await page.mouse.move(m.x, m.y);
        await page.mouse.down();
        await page.mouse.move(m.x - 150, m.y - 60, { steps: 8 });
        await page.mouse.up();
        // map-view is saved on moveend, which fires only once Leaflet's drag
        // inertia ends (about 1-1.5 s, machine-dependent): wait for it, not a
        // fixed delay (review r2 R1).
        await page.waitForFunction(b => localStorage.getItem('map-view') !== b, before, { timeout: 5000 }).catch(() => {});
        const panned = await page.evaluate(() => localStorage.getItem('map-view'));
        assert.notEqual(panned, before, 'the drag did not move the map');
        const reload = page.waitForResponse(r => new URL(r.url()).pathname === '/api/nodes' && new URL(r.url()).searchParams.get('lastHeard') === '7d', { timeout: 15000 });
        await page.evaluate(() => { const sel = document.getElementById('mcLastHeard'); sel.value = '7d'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
        await reload;
        await page.waitForTimeout(1500);
        assert.equal(await page.evaluate(() => localStorage.getItem('map-view')), panned, 'the reload moved the view back');
        assert.deepEqual(page._errors, []);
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
