/**
 * E2E #1038 M5: the map time machine.
 *
 * At 1280x800 (mouse) and 375x560 (touch), each in light and dark, from a
 * cold start on Home with real taps (Map in the nav, then the time machine
 * button beside the zoom buttons):
 *   - it opens at the latest month, with the honesty note, and the deep
 *     link gets time=YYYY-MM;
 *   - scrubbing (a tap on the slider's start, then arrow keys) moves the
 *     month, the counter and the link;
 *   - play advances the month and writes play=1; pause stops it;
 *   - the role filter (Map Controls) and the foreign toggle change the
 *     counter and the markers on the map;
 *   - a tap on a marker opens its popup with the node's name;
 *   - the panel covers no map control (zoom, layers, the gear, the time
 *     machine button): each is the topmost element at its centre;
 *   - /api/nodes/timeline is requested once, never per step;
 *   - the dots are small at country zoom (6-8 px) and grow when you zoom
 *     in, capped at the static map's marker size;
 *   - the map's own markers are not just classed hidden: none is the
 *     topmost element at its centre while the time machine is open;
 *   - a dot tapped just below or just above the panel opens a popup that
 *     is fully visible (its close button and link topmost), never under
 *     the panel;
 *   - with clustering off, the offset lines and true-position dots of
 *     displaced map markers are hidden while it is open, and back after;
 *   - one map tool at a time: the Path profile and the Predicted reach
 *     close it, opening it disarms the reach, and its button is hidden
 *     while the Path profile picks or is open (#839 §2, §3);
 *   - the legend under the counter names the roles shown, in the dots' own
 *     colours, and "new" / "fading"; it follows the role filter and the
 *     step; on a phone it is closed behind a Legend button in the header
 *     and, opened, still covers no map control.
 * Deep links: time=YYYY-MM, YYYY-MM-DD, speed=week, foreign=1, play=1.
 * While playing, navigating to another map deep link during a pan disposes
 * the old canvas paths and pending redraws before the renderer is removed.
 * One case runs against the real endpoint (the CI fixture) for its
 * columnar shape; the fixture's nodes are in California, so all of them
 * are foreign (outside every Danish kommune) and show only with Foreign on.
 *
 * The other cases answer /api/nodes/timeline with a small hand-made
 * history (today = 2026-12-15) whose numbers are worked out below.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-1038-map-timemachine-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
let failures = 0;
function assert(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }

const day = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / 86400000);
// Short keys, as the server sends for a nodes row (#772 prefix).
const K = (c) => c.repeat(8);
// The response is columnar (cmd/server/node_timeline.go): the history is
// written as rows and turned into one array per field.
function columns(rows) {
  const c = { k: [], n: [], r: [], la: [], lo: [], f: [], l: [], x: [] };
  rows.forEach((e) => { for (const f of Object.keys(c)) c[f].push(f === 'x' ? (e.x ? 1 : 0) : e[f]); });
  return c;
}
// Around the fixture's map centre (37.45, -122), far enough apart to tap.
const HISTORY = Object.assign({
  today: day('2026-12-15'),
  generatedAt: '2026-12-15T12:00:00Z',
}, columns([
    { k: K('1'), n: 'TM Repeater June', r: 'repeater', la: 37.45, lo: -122.30, f: day('2026-06-10'), l: day('2026-12-15') },
    { k: K('2'), n: 'TM Repeater Silent', r: 'repeater', la: 37.60, lo: -122.10, f: day('2026-07-05'), l: day('2026-08-20') },
    { k: K('3'), n: 'TM Repeater September', r: 'repeater', la: 37.30, lo: -121.90, f: day('2026-09-02'), l: day('2026-12-14') },
    { k: K('4'), n: 'TM Companion', r: 'companion', la: 37.45, lo: -121.75, f: day('2026-09-15'), l: day('2026-09-15') },
    { k: K('5'), n: 'TM Room', r: 'room', la: 37.70, lo: -122.35, f: day('2026-07-20'), l: day('2026-12-15') },
    { k: K('6'), n: 'TM Foreign', r: 'repeater', la: 37.20, lo: -122.25, f: day('2026-09-10'), l: day('2026-12-15'), x: true },
  ].concat(Array.from({ length: 20 }, (_, i) => ({
    k: K('a').slice(0, 6) + String(10 + i), n: 'TM October ' + i, r: 'repeater',
    la: 37.80 + (i % 5) * 0.03, lo: -121.70 + Math.floor(i / 5) * 0.03, f: day('2026-10-01') + i, l: day('2026-12-15'),
  }))).sort((a, b) => a.f - b.f)));
// Worked out by hand from the history (foreign hidden unless said):
//   September (1-30):  June, September, Companion, Room active; Silent faded
//                      (last heard 20 Aug); September + Companion new.
//   15 September:      June, September, Room active, Companion new; Silent
//                      faded (20 Aug is within 30 days).
//   week 14-20 Sep:    the same four, Companion new.
//   June (first month): only June, new.
//   October:           June, September, Room + 20 October nodes (new);
//                      Companion faded (15 Sep).
const SEPT = '4 active, 2 new this month';
const SEPT_FOREIGN = '5 active, 3 new this month';
const SEPT_NO_REPEATERS = '2 active, 1 new this month';

async function newPage(browser, w, h, touch, theme, stub) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, isMobile: touch, hasTouch: touch, colorScheme: theme, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  const timeline = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => { if (/\/api\/nodes\/timeline/.test(r.url())) timeline.push(r.url()); });
  if (stub) await page.route('**/api/nodes/timeline', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(HISTORY) }));
  return { ctx, page, errors, timeline };
}

// #1905: the map's own markers and offset lines come with the node list;
// map.js marks the container data-loaded once that load has drawn them
// (renderMarkers). A step that counts them waits for it, not for a time.
const mapLoaded = (page) => page.waitForSelector('#leaflet-map[data-loaded="true"]', { state: 'attached', timeout: 15000 });

async function settle(page) {
  await page.waitForTimeout(800);
  await page.evaluate(() => document.querySelectorAll('.gesture-hint-dismiss').forEach((b) => b.click()));
  await page.waitForTimeout(200);
}

const counter = (page) => page.textContent('[data-testid="tm-counter"]');
const dateText = (page) => page.textContent('[data-testid="tm-date"]');
const hash = (page) => page.evaluate(() => location.hash);
// The time machine's markers on the map (each has its node index).
const tmMarkers = (page) => page.evaluate(() => { let n = 0; window.__mc_map.eachLayer((l) => { if (l.tmIdx != null) n++; }); return n; });
// The widest time machine dot on screen in px (2 * radius + stroke), the
// zoom, and the ring width of the new ones.
// A new node's dot is the one whose ring is more opaque than a plain
// border (markerStyle).
const dotSizes = (page) => page.evaluate(() => {
  const out = { zoom: window.__mc_map.getZoom(), plain: 0, fresh: 0, ring: 0 };
  window.__mc_map.eachLayer((l) => {
    if (l.tmIdx == null) return;
    const w = 2 * l.options.radius + l.options.weight;
    if (l.options.opacity > 0.5) { out.fresh = Math.max(out.fresh, w); out.ring = Math.max(out.ring, l.options.weight); } else out.plain = Math.max(out.plain, w);
  });
  return out;
});
const tap = async (page, touch, sel) => (touch ? page.tap(sel) : page.click(sel));
// The legend: shown or not, its labels, each swatch's fill, the fill of a
// time machine dot per role, its place under the counter and its rows.
const legend = (page) => page.evaluate(() => {
  const lg = document.querySelector('[data-testid="tm-legend"]');
  const btn = document.querySelector('[data-testid="tm-legend-btn"]');
  const dots = {};
  window.__mc_map.eachLayer((l) => { if (l.tmIdx != null && l.options.opacity <= 0.5 && l.options.fillOpacity > 0.5) dots[l.options.fillColor] = 1; });
  const items = [...lg.querySelectorAll('.tm-legend-item')];
  const now = document.querySelector('.tm-now');
  return {
    shown: !!(lg.getClientRects().length),
    labels: items.map((li) => li.textContent),
    fills: items.filter((li) => li.dataset.role).map((li) => li.querySelector('circle').getAttribute('fill')),
    roleColours: items.filter((li) => li.dataset.role).map((li) => window.ROLE_COLORS[li.dataset.role]),
    dotFills: Object.keys(dots),
    under: now.nextElementSibling === lg,
    rows: [...lg.querySelectorAll('.tm-legend-row')].map((r) => Math.round(r.getBoundingClientRect().height)),
    btnShown: !!(btn && btn.getClientRects().length),
    btnInHead: !!(btn && btn.closest('.tm-head')),
    expanded: btn && btn.getAttribute('aria-expanded'),
  };
});
// Each map control must be the topmost element at its centre, and the panel
// inside the map; small lists the panel's controls under 44 px.
const coverCheck = (page) => page.evaluate(() => {
  const sels = ['.leaflet-control-zoom-in', '.leaflet-control-zoom-out', '.leaflet-control-layers-toggle', '.map-controls-toggle', '[data-testid="tm-toggle"]'];
  const out = [];
  for (const s of sels) {
    const e = document.querySelector(s);
    if (!e) { out.push(s + ' missing'); continue; }
    const r = e.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!(top === e || e.contains(top) || (top && top.contains(e)))) out.push(s + ' covered by ' + (top && (top.className || top.tagName)));
  }
  const p = document.querySelector('[data-testid="tm-panel"]').getBoundingClientRect();
  const m = document.getElementById('leaflet-map').getBoundingClientRect();
  if (p.left < m.left || p.right > m.right + 0.5 || p.top < m.top || p.bottom > m.bottom + 0.5) out.push('panel outside the map ' + JSON.stringify([p.left, p.top, p.right, p.bottom]));
  const small = [...document.querySelectorAll('.tm-panel button, .tm-panel .tm-foreign')].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && (r.height < 44 || r.width < 44); }).map((b) => b.className);
  return { out, small, panel: { top: Math.round(p.top), height: Math.round(p.height) } };
});
// How many of the map's own markers are the topmost element at their
// centre (the marker pane's icons and clusters).
const staticMarkersOnTop = (page) => page.evaluate(() => {
  let n = 0;
  document.querySelectorAll('.leaflet-marker-pane > *').forEach((e) => {
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (top && (top === e || e.contains(top))) n++;
  });
  return n;
});
// Pans the map so the time machine dot nearest the map's centre sits at
// page point (x, y); returns that point, or null when no dot is shown.
const putDotAt = (page, x, y) => page.evaluate(([x, y]) => {
  const map = window.__mc_map, box = map.getContainer().getBoundingClientRect();
  map.stop(); // an earlier popup's pan must not run on after this one
  const c = map.getSize().divideBy(2);
  let best = null;
  map.eachLayer((l) => {
    if (l.tmIdx == null) return;
    const p = map.latLngToContainerPoint(l.getLatLng());
    const d = p.distanceTo(c);
    if (!best || d < best.d) best = { p, d };
  });
  if (!best) return null;
  map.panBy([best.p.x - (x - box.left), best.p.y - (y - box.top)], { animate: false });
  return { x, y };
}, [x, y]);
// The open popup: whether it overlaps the panel, and whether its close
// button and its link are the topmost elements at their centres.
const popupVisible = (page) => page.evaluate(() => {
  const pop = document.querySelector('.tm-popup');
  if (!pop) return { open: false };
  const r = pop.getBoundingClientRect(), p = document.querySelector('[data-testid="tm-panel"]').getBoundingClientRect();
  const onTop = (sel) => {
    const e = pop.querySelector(sel);
    if (!e) return false;
    const b = e.getBoundingClientRect();
    const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!top && (top === e || e.contains(top));
  };
  const overlap = r.left < p.right && r.right > p.left && r.top < p.bottom && r.bottom > p.top;
  return { open: true, overlap, close: onTop('.leaflet-popup-close-button'), link: onTop('.tm-popup-link'), popup: [Math.round(r.top), Math.round(r.bottom)], panel: [Math.round(p.top), Math.round(p.bottom)] };
});
async function waitText(page, sel, text, ms) {
  await page.waitForFunction(([s, t]) => { const e = document.querySelector(s); return e && e.textContent === t; }, [sel, text], { timeout: ms || 8000 }).catch(() => {});
  return page.textContent(sel);
}

async function walk(browser, w, h, touch, theme) {
  const label = `${w}x${h} ${touch ? 'touch' : 'mouse'} ${theme}`;
  console.log(`\n--- ${label}: cold start, real ${touch ? 'taps' : 'clicks'} ---`);
  const { ctx, page, errors, timeline } = await newPage(browser, w, h, touch, theme, true);
  await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
  await settle(page);
  assert(await page.evaluate((t) => document.documentElement.getAttribute('data-theme') === t, theme), `${label}: theme is ${theme}`);
  await tap(page, touch, touch ? '.bottom-nav [data-route="map"]' : '.nav-link[data-route="map"]');
  await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible', timeout: 15000 });
  await settle(page);
  assert(timeline.length === 0, `${label}: nothing requested before the time machine opens`);
  await mapLoaded(page);
  const staticBefore = await staticMarkersOnTop(page);
  await tap(page, touch, '[data-testid="tm-toggle"]');
  await page.waitForSelector('[data-testid="tm-panel"]', { state: 'visible' });
  assert(await waitText(page, '[data-testid="tm-date"]', 'December 2026') === 'December 2026', `${label}: opens at the latest month`);
  assert(/time=2026-12(&|$)/.test(await hash(page)), `${label}: link has time=2026-12 (${await hash(page)})`);
  assert(/First heard by MeshView: more observers also make nodes appear\./.test(await page.textContent('[data-testid="tm-panel"]')), `${label}: the honesty note`);
  assert(await page.getAttribute('[data-testid="tm-toggle"]', 'aria-pressed') === 'true', `${label}: the button says it is open`);
  assert(await page.evaluate(() => document.getElementById('map-wrap').classList.contains('tm-active')), `${label}: the map's own markers are hidden`);
  assert(staticBefore > 0 && await staticMarkersOnTop(page) === 0, `${label}: none of the ${staticBefore} map markers on top before is on top now: ${await staticMarkersOnTop(page)}`);

  // No map control is covered, and the panel fits the map.
  const cover = await coverCheck(page);
  assert(cover.out.length === 0, `${label}: no map control covered (${cover.out.join('; ') || 'ok'})`);
  if (touch) assert(cover.small.length === 0, `${label}: every panel control is at least 44px (${cover.small.join(',') || 'ok'})`);

  // The legend: the roles in the data, in the dots' colours, then the states.
  const LEGEND = ['Repeaters', 'Companions', 'Room Servers', 'New this month', 'Fading: silent, gone after 30 days'];
  let lg = await legend(page);
  assert(JSON.stringify(lg.labels) === JSON.stringify(LEGEND), `${label}: legend labels ${JSON.stringify(lg.labels)}`);
  assert(lg.under, `${label}: the legend is right under the counter`);
  // December shows no companion (silent since September), so the dots have
  // two of the three role colours; each is the legend's.
  assert(lg.fills.length === 3 && JSON.stringify(lg.fills) === JSON.stringify(lg.roleColours) && lg.dotFills.length === 2 && lg.dotFills.every((f) => lg.fills.includes(f)),
    `${label}: legend swatches are the role colours the dots use (${lg.fills.join(',')}; dots ${lg.dotFills.join(',')})`);
  if (touch) {
    assert(!lg.shown && lg.btnShown && lg.btnInHead && lg.expanded === 'false', `${label}: on a phone the legend is closed behind a Legend button in the header`);
    const closedHeight = cover.panel.height;
    await tap(page, touch, '[data-testid="tm-legend-btn"]');
    lg = await legend(page);
    assert(lg.shown && lg.expanded === 'true', `${label}: the Legend button opens it`);
    const opened = await coverCheck(page);
    assert(opened.out.length === 0, `${label}: opened, the legend covers no map control (${opened.out.join('; ') || 'ok'}); panel ${closedHeight} -> ${opened.panel.height} px, top ${opened.panel.top}`);
    assert(lg.rows.every((hgt) => hgt <= 44), `${label}: legend rows ${lg.rows.join(',')} px`);
    await tap(page, touch, '[data-testid="tm-legend-btn"]');
    lg = await legend(page);
    assert(!lg.shown && lg.expanded === 'false', `${label}: and closes it again`);
    assert((await coverCheck(page)).panel.height === closedHeight, `${label}: closed, the panel is its old height`);
  } else {
    assert(lg.shown && !lg.btnShown, `${label}: on a wide screen the legend is open, no button`);
    assert(lg.rows.length === 2 && lg.rows.every((hgt) => hgt <= 20), `${label}: two one-line rows (${lg.rows.join(',')} px)`);
  }

  // Scrub: a tap at the slider's start is the first month (June).
  const box = await page.locator('[data-testid="tm-slider"]').boundingBox();
  if (touch) await page.touchscreen.tap(box.x + 4, box.y + box.height / 2);
  else await page.mouse.click(box.x + 4, box.y + box.height / 2);
  assert(await waitText(page, '[data-testid="tm-date"]', 'June 2026') === 'June 2026', `${label}: a tap at the slider's start scrubs to June 2026`);
  assert(await waitText(page, '[data-testid="tm-counter"]', '1 active, 1 new this month') === '1 active, 1 new this month', `${label}: June counter`);
  await page.focus('[data-testid="tm-slider"]');
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
  assert(await waitText(page, '[data-testid="tm-date"]', 'September 2026') === 'September 2026', `${label}: three steps right is September`);
  assert(await waitText(page, '[data-testid="tm-counter"]', SEPT) === SEPT, `${label}: September counter "${await counter(page)}"`);
  // A new dot: radius at most 1 px more and a 1 px ring, so at most 2 px
  // wider than the others (markerStyle; unit-tested).
  const sizes = await dotSizes(page);
  assert(sizes.plain > 0 && sizes.plain <= 16 && sizes.fresh > 0 && sizes.ring === 1 && sizes.fresh <= sizes.plain + 2,
    `${label}: zoom ${sizes.zoom}, dots ${sizes.plain} px, new ones ${sizes.fresh} px with a ${sizes.ring} px ring`);
  await page.waitForTimeout(100);
  assert(/time=2026-09(&|$)/.test(await hash(page)), `${label}: link follows the scrub (${await hash(page)})`);
  assert(await tmMarkers(page) === 5, `${label}: 5 markers in September (4 active + 1 faded): ${await tmMarkers(page)}`);

  // A marker opens its popup (the companion, alone in the east).
  const pt = await page.evaluate(() => { const p = window.__mc_map.latLngToContainerPoint([37.45, -121.75]); const r = window.__mc_map.getContainer().getBoundingClientRect(); return { x: r.left + p.x, y: r.top + p.y }; });
  if (touch) await page.touchscreen.tap(pt.x, pt.y); else await page.mouse.click(pt.x, pt.y);
  await page.waitForSelector('.tm-popup', { timeout: 4000 }).catch(() => {});
  const pop = await page.evaluate(() => { const e = document.querySelector('.tm-popup'); return e ? e.textContent : ''; });
  assert(/TM Companion/.test(pop) && /First heard by MeshView: 15 Sep 2026/.test(pop), `${label}: a tap on a marker opens its popup ("${pop.slice(0, 80)}")`);
  await page.evaluate(() => window.__mc_map.closePopup());

  // A dot just below the panel (the strip above the map credit) and one
  // just above it: each popup is fully visible, never under the panel.
  const view = await page.evaluate(() => { const m = window.__mc_map; return { c: m.getCenter(), z: m.getZoom() }; });
  const pb = await page.locator('[data-testid="tm-panel"]').boundingBox();
  for (const [where, y] of [['below', pb.y + pb.height + 8], ['above', pb.y - 12]]) {
    const at = await putDotAt(page, pb.x + 50, y);
    await page.waitForTimeout(600); // apart from the last tap: not a double tap
    const free = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return !!e && !e.closest('.tm-panel') && !!e.closest('#leaflet-map'); }, [at.x, at.y]);
    if (touch) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y);
    await page.waitForSelector('.tm-popup', { timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(600); // the popup's pan
    const v = await popupVisible(page);
    assert(free && v.open && !v.overlap && v.close && v.link,
      `${label}: a dot just ${where} the panel opens a fully visible popup (tap at ${at.x},${Math.round(at.y)} on the map: ${free}; ${JSON.stringify(v)})`);
    await page.evaluate(() => window.__mc_map.closePopup());
  }
  await page.evaluate((v) => window.__mc_map.setView(v.c, v.z, { animate: false }), view);
  await page.waitForTimeout(150);

  // Foreign toggle.
  await tap(page, touch, '.tm-foreign');
  assert(await waitText(page, '[data-testid="tm-counter"]', SEPT_FOREIGN) === SEPT_FOREIGN, `${label}: foreign shown: "${await counter(page)}"`);
  await page.waitForTimeout(100);
  assert(/foreign=1/.test(await hash(page)), `${label}: link has foreign=1`);
  assert(await tmMarkers(page) === 6, `${label}: 6 markers with the foreign one`);
  await tap(page, touch, '.tm-foreign');
  assert(await waitText(page, '[data-testid="tm-counter"]', SEPT) === SEPT, `${label}: foreign hidden again`);

  // Role filter: Repeaters off in Map Controls (opened with the gear on a phone).
  const controlsOpen = await page.evaluate(() => { const c = document.getElementById('mapControls'); return c && !c.classList.contains('collapsed') && c.getBoundingClientRect().width > 0; });
  if (!controlsOpen) await tap(page, touch, '#mapControlsToggle');
  await page.waitForSelector('#mcRole_repeater', { state: 'visible', timeout: 5000 }).catch(() => {});
  await tap(page, touch, 'label[for="mcRole_repeater"]');
  assert(await waitText(page, '[data-testid="tm-counter"]', SEPT_NO_REPEATERS) === SEPT_NO_REPEATERS, `${label}: repeaters off: "${await counter(page)}"`);
  assert(await tmMarkers(page) === 2, `${label}: 2 markers without repeaters: ${await tmMarkers(page)}`);
  assert(!(await legend(page)).labels.includes('Repeaters'), `${label}: the legend drops Repeaters (${(await legend(page)).labels.join(', ')})`);
  await tap(page, touch, 'label[for="mcRole_repeater"]');
  assert(await waitText(page, '[data-testid="tm-counter"]', SEPT) === SEPT, `${label}: repeaters back`);
  assert((await legend(page)).labels[0] === 'Repeaters', `${label}: and in the legend again`);
  if (!controlsOpen) await tap(page, touch, '#mapControlsToggle');

  // Play, then pause.
  await tap(page, touch, '[data-testid="tm-play"]');
  assert(await waitText(page, '[data-testid="tm-date"]', 'October 2026', 4000) === 'October 2026', `${label}: play moves on to October`);
  await page.waitForTimeout(1200);
  assert(/play=1/.test(await hash(page)), `${label}: link has play=1 while playing (${await hash(page)})`);
  await tap(page, touch, '[data-testid="tm-play"]');
  const paused = await dateText(page);
  await page.waitForTimeout(1600);
  assert(await dateText(page) === paused, `${label}: pause stops it at ${paused}`);
  assert(!/play=1/.test(await hash(page)), `${label}: play=1 gone after pause`);
  assert(await page.getAttribute('[data-testid="tm-play"]', 'aria-pressed') === 'false', `${label}: the play button says paused`);

  // Speed: Day keeps the moment.
  await tap(page, touch, '.tm-speed-btn[data-speed="day"]');
  await page.waitForTimeout(200);
  assert(/^\d+ \w{3} 2026$/.test(await dateText(page)), `${label}: Day speed shows a day (${await dateText(page)})`);
  assert(/time=2026-\d\d-\d\d/.test(await hash(page)), `${label}: link has a day (${await hash(page)})`);
  assert((await legend(page)).labels.includes('New this day'), `${label}: the legend says "New this day"`);

  // Close.
  await tap(page, touch, '.tm-close');
  await page.waitForTimeout(200);
  assert(!(await page.$('[data-testid="tm-panel"]')), `${label}: closed`);
  assert(!/time=/.test(await hash(page)), `${label}: link params gone (${await hash(page)})`);
  assert(await tmMarkers(page) === 0, `${label}: no time machine markers left`);
  assert(!(await page.evaluate(() => document.getElementById('map-wrap').classList.contains('tm-active'))), `${label}: the map's markers are back`);
  assert(timeline.length === 1, `${label}: /api/nodes/timeline requested once (${timeline.length})`);
  assert(errors.length === 0, `${label}: no page errors ${errors.join(' | ')}`);
  await ctx.close();
}

async function deepLinks(browser) {
  console.log('\n--- deep links (cold loads) ---');
  const cases = [
    ['time=2026-09', 'September 2026', SEPT, 'month'],
    ['time=2026-09&foreign=1', 'September 2026', SEPT_FOREIGN, 'month'],
    ['time=2026-09-15', '15 Sep 2026', '4 active, 1 new this day', 'day'],
    ['time=2026-09-16&speed=week', '14–20 Sep 2026', '4 active, 1 new this week', 'week'],
  ];
  for (const [qs, date, count, speed] of cases) {
    const { ctx, page, errors, timeline } = await newPage(browser, 375, 560, true, 'dark', true);
    await page.goto(BASE + '/#/map?' + qs, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="tm-panel"]', { timeout: 15000 });
    assert(await waitText(page, '[data-testid="tm-date"]', date) === date, `${qs}: date ${await dateText(page)}`);
    assert(await waitText(page, '[data-testid="tm-counter"]', count) === count, `${qs}: counter ${await counter(page)}`);
    assert(await page.getAttribute(`.tm-speed-btn[data-speed="${speed}"]`, 'aria-pressed') === 'true', `${qs}: speed ${speed}`);
    assert(timeline.length === 1 && errors.length === 0, `${qs}: one request, no errors`);
    await ctx.close();
  }
  const article = await newPage(browser, 375, 560, true, 'light', true);
  try {
    await article.page.route('**/api/config/client', async route => {
      const cfg = await (await route.fetch()).json();
      cfg.growth = { events: [{ date: '2026-09-15', label: '<Press coverage>' }] };
      await route.fulfill({ json: cfg });
    });
    await article.page.goto(BASE + '/#/map?time=2026-09-16&speed=week', {waitUntil:'domcontentloaded'});
    const expected = '14–20 Sep 2026 · <Press coverage>';
    assert(await waitText(article.page, '[data-testid="tm-date"]', expected) === expected, 'event in the selected ISO week');
  } finally { await article.ctx.close(); }
  // play=1 plays from the link.
  const { ctx, page } = await newPage(browser, 1280, 800, false, 'light', true);
  await page.goto(BASE + '/#/map?time=2026-07&play=1', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="tm-panel"]', { timeout: 15000 });
  assert(await page.getAttribute('[data-testid="tm-play"]', 'aria-pressed') === 'true', 'play=1: playing on load');
  assert(await waitText(page, '[data-testid="tm-date"]', 'August 2026', 4000) === 'August 2026', 'play=1: moves on from July');
  // A bad time is no time machine, and the map still works.
  await page.goto(BASE + '/#/map?time=2026-13', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="tm-toggle"]', { timeout: 15000 });
  assert(!(await page.$('[data-testid="tm-panel"]')), 'time=2026-13: closed');
  await ctx.close();
}

// #1414: a playback tick has queued a real Leaflet canvas redraw. Ending
// an animated pan at map removal can cause another, synchronous redraw.
// The old canvas must already be detached when the map stops that pan.
async function playbackNavigation(browser) {
  console.log('\n--- playing while navigating between map links ---');
  const { ctx, page, errors } = await newPage(browser, 1280, 800, false, 'dark', false);
  try {
    const history = Object.assign({ today: HISTORY.today, generatedAt: HISTORY.generatedAt }, columns(
      Array.from({ length: 25 }, (_, i) => ({
        k: i.toString(16).padStart(8, '0'), n: 'TM May ' + i, r: 'repeater',
        la: 56.15 + (i % 6) * 0.02, lo: 10.9 + Math.floor(i / 6) * 0.04,
        f: day('2026-05-01') + i, l: HISTORY.today,
      }))));
    await page.route('**/api/nodes/timeline', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(history) }));
    const link = (zoom) => `#/map?lat=56.2&lon=11.0&zoom=${zoom}&time=2026-05-05&play=1`;
    await page.goto(BASE + '/' + link(7), { waitUntil: 'domcontentloaded' });
    const ready = (zoom) => page.waitForFunction((z) => {
      const m = window.__mc_map;
      if (!m || m === window.__tmOldMap || m.getZoom() !== z) return false;
      let n = 0;
      m.eachLayer((l) => { if (l.tmIdx != null) n++; });
      return n > 0 && document.querySelector('[data-testid="tm-play"]')?.getAttribute('aria-pressed') === 'true';
    }, zoom, { timeout: 15000 });
    await ready(7);
    await page.evaluate(() => {
      // Observe the actual Leaflet calls without replacing their behaviour.
      window.__tmDisposals = [];
      const proto = L.Canvas.prototype;
      const destroy = proto._destroyContainer;
      proto._destroyContainer = function (...args) {
        if (this.options.pane === 'tmPane') window.__tmDisposals.push(Object.keys(this._layers).length);
        return destroy.apply(this, args);
      };
    });
    for (const zoom of [6, 7, 6]) {
      const pending = await page.evaluate((target) => new Promise((resolve, reject) => {
        const date = () => document.querySelector('[data-testid="tm-date"]').textContent;
        const start = performance.now(), oldDate = date();
        function tick() {
          if (date() !== oldDate) {
            const m = window.__tmOldMap = window.__mc_map;
            let renderer;
            m.eachLayer((l) => { if (l instanceof L.Canvas && l.options.pane === 'tmPane') renderer = l; });
            // Schedule a genuine animated pan, still in progress when the
            // hash changes. This is not a mocked renderer or injected error.
            m.panBy([24, 0], { animate: true, duration: 1 });
            const state = { redraw: !!renderer?._redrawRequest, pan: !!m._panAnim?._inProgress };
            location.hash = target;
            resolve(state);
          } else if (performance.now() - start > 5000) reject(new Error('play did not advance'));
          else requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      }), link(zoom));
      assert(pending.redraw && pending.pan, `navigation to zoom ${zoom}: pending playback redraw and animated pan`);
      await ready(zoom);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert(await tmMarkers(page) > 0 && /play=1/.test(await hash(page)), `navigation to zoom ${zoom}: new map and playing share link`);
    }
    const disposals = await page.evaluate(() => window.__tmDisposals);
    assert(disposals.length === 3 && disposals.every((n) => n === 0), `all three retired canvases removed after their paths (${disposals})`);
    assert(errors.length === 0, `navigation emitted no page errors (${errors.join(' | ')})`);
  } finally {
    await ctx.close();
  }
}

// With clustering off the map draws an offset line and a true-position dot
// for each displaced marker (deconflictLabels): today's layout, which must
// not show through the historical view.
async function offsetIndicators(browser) {
  for (const [w, h, touch] of [[1280, 800, false], [375, 560, true]]) {
    const label = `${w}x${h} clustering off`;
    console.log(`\n--- ${label}: offset lines ---`);
    const { ctx, page, errors } = await newPage(browser, w, h, touch, 'light', true);
    await ctx.addInitScript(() => localStorage.setItem('meshcore-map-clustering', 'false'));
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible', timeout: 15000 });
    await settle(page);
    // Every SVG path in the overlay pane, found by shape rather than by the
    // class that hides them: on this map they are all offset lines (dashed)
    // and true-position dots. The time machine draws on its own canvas.
    const shown = () => page.evaluate(() => {
      let visible = 0, top = 0;
      const all = [...document.querySelectorAll('.leaflet-overlay-pane svg path')];
      const dashed = all.filter((e) => e.getAttribute('stroke-dasharray') === '6,4').length;
      for (const e of all) {
        const r = e.getBoundingClientRect();
        if (!r.width && !r.height) continue;
        if (getComputedStyle(e).visibility !== 'hidden') visible++;
        const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (t === e) top++;
      }
      return { all: all.length, dashed, visible, top };
    });
    await mapLoaded(page);
    const before = await shown();
    assert(before.dashed > 0 && before.all > before.dashed && before.visible > 0, `${label}: offset lines and dots drawn before (${JSON.stringify(before)})`);
    await tap(page, touch, '[data-testid="tm-toggle"]');
    await page.waitForFunction(() => /\d+ active/.test((document.querySelector('[data-testid="tm-counter"]') || {}).textContent || ''), null, { timeout: 8000 });
    const open = await shown();
    assert(open.all > 0 && open.visible === 0 && open.top === 0, `${label}: none visible or on top while open (${JSON.stringify(open)})`);
    await tap(page, touch, '.tm-close');
    await page.waitForTimeout(200);
    const after = await shown();
    assert(after.visible > 0, `${label}: back after close (${JSON.stringify(after)})`);
    assert(errors.length === 0, `${label}: no page errors ${errors.join(' | ')}`);
    await ctx.close();
  }
}

// One map tool at a time (#941). The client config offers the Path profile
// and the Predicted reach; a profile request gets the fixed "too long"
// refusal, so nothing is measured.
async function otherTools(browser) {
  for (const [w, h, touch] of [[1280, 800, false], [375, 560, true]]) {
    const label = `${w}x${h} other map tools`;
    console.log(`\n--- ${label} ---`);
    const { ctx, page, errors } = await newPage(browser, w, h, touch, 'light', true);
    await ctx.route('**/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = { enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort', minZoom: 7, maxZoom: 19, profile: true };
      config.coverage = { enabled: true };
      await route.fulfill({ response, json: config });
    });
    await ctx.route((u) => new URL(u).pathname === '/api/terrain/profile', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'path too long', maxPathKm: 80 }) }));
    await ctx.route((u) => new URL(u).pathname === '/api/map/dhm/wms', (route) => route.abort());
    const state = () => page.evaluate(() => {
      const vis = (sel) => { const e = document.querySelector(sel); return !!(e && e.getBoundingClientRect().width > 0); };
      const pressed = (sel) => { const e = document.querySelector(sel); return e ? e.getAttribute('aria-pressed') : null; };
      return {
        tm: document.getElementById('map-wrap').classList.contains('tm-active'),
        tmPanel: vis('[data-testid="tm-panel"]'),
        tmToggle: vis('[data-testid="tm-toggle"]'),
        profile: pressed('[data-testid="map-profile-toggle"]'),
        profileOpen: !!document.querySelector('.tp-panel.is-open'),
        reach: pressed('[data-testid="map-reach-toggle"]'),
        time: /[?&]time=/.test(location.hash),
      };
    });
    const openTm = async () => {
      await tap(page, touch, '[data-testid="tm-toggle"]');
      await page.waitForFunction(() => /\d+ active/.test((document.querySelector('[data-testid="tm-counter"]') || {}).textContent || ''), null, { timeout: 8000 });
    };
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="map-profile-toggle"]', { state: 'visible', timeout: 15000 });
    await page.waitForSelector('[data-testid="map-reach-toggle"]', { state: 'visible', timeout: 15000 });
    await settle(page);

    await openTm();
    await tap(page, touch, '[data-testid="map-profile-toggle"]');
    let st = await state();
    assert(st.profile === 'true' && !st.tm && !st.tmPanel && !st.time, `${label}: picking with the ruler closes the time machine (${JSON.stringify(st)})`);
    assert(!st.tmToggle, `${label}: its button is hidden while the profile picks`);
    await tap(page, touch, '[data-testid="map-profile-toggle"]');
    st = await state();
    assert(st.profile === 'false' && st.tmToggle, `${label}: the ruler disarmed, its button is back (${JSON.stringify(st)})`);

    await openTm();
    await tap(page, touch, '[data-testid="map-reach-toggle"]');
    st = await state();
    assert(st.reach === 'true' && !st.tm && !st.tmPanel && !st.time && st.tmToggle, `${label}: arming the reach closes the time machine (${JSON.stringify(st)})`);
    await openTm();
    st = await state();
    assert(st.tm && st.reach === 'false', `${label}: opening the time machine disarms the reach (${JSON.stringify(st)})`);

    // A link with both: the profile, opened after the map, wins.
    await page.goto(BASE + '/#/map?time=2026-06&profile=55.70000,12.50000,55.60000,12.60000', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tp-panel.is-open', { timeout: 15000 });
    await page.waitForTimeout(300);
    st = await state();
    assert(st.profileOpen && !st.tm && !st.tmPanel && !st.time && !st.tmToggle, `${label}: a profile link closes it and hides its button (${JSON.stringify(st)})`);
    await tap(page, touch, '[data-testid="tp-close"]');
    await page.waitForTimeout(200);
    st = await state();
    assert(!st.profileOpen && st.tmToggle, `${label}: the profile closed, its button is back (${JSON.stringify(st)})`);
    await openTm();
    st = await state();
    assert(st.tm && !st.profileOpen, `${label}: and it opens again`);
    assert(errors.length === 0, `${label}: no page errors ${errors.join(' | ')}`);
    await ctx.close();
  }
}

async function realEndpoint(browser) {
  console.log('\n--- the real /api/nodes/timeline (fixture) ---');
  const { ctx, page, errors, timeline } = await newPage(browser, 1280, 800, false, 'dark', false);
  const res = await page.request.get(BASE + '/api/nodes/timeline');
  const body = await res.json();
  const n = Array.isArray(body.k) ? body.k.length : -1;
  assert(res.status() === 200 && Number.isInteger(body.today) && n > 0 && !('nodes' in body), `200, columnar, ${n} nodes`);
  assert(['n', 'r', 'la', 'lo', 'f', 'l', 'x'].every((f) => Array.isArray(body[f]) && body[f].length === n), 'every column has one entry per node');
  assert(body.k.every((k) => /^[0-9a-f]{8,63}$/.test(k)), 'every key is a short hex prefix (8+), inactive nodes too');
  assert(body.k.every((k, i) => typeof body.n[i] === 'string' && typeof body.r[i] === 'string' && typeof body.la[i] === 'number' && typeof body.lo[i] === 'number'
    && Number.isInteger(body.f[i]) && Number.isInteger(body.l[i]) && body.l[i] >= body.f[i]), 'entry types; l >= f');
  assert(body.f.every((f, i) => i === 0 || body.f[i - 1] <= f), 'sorted by first heard');
  assert(body.x.every((x) => x === 1), 'the fixture is in California: every node is foreign (outside every Danish kommune)');
  // A short key opens its node through the node page's lookup (#772).
  const short = body.k.find((k) => k.length < 64);
  const nodeRes = await page.request.get(BASE + '/api/nodes/' + short);
  assert(nodeRes.status() === 200 && String(((await nodeRes.json()).node || {}).public_key || '').startsWith(short), `GET /api/nodes/${short} resolves the short key`);
  // An inactive-only node's short key opens its inactive page (#199): the
  // lookup falls back to inactive_nodes (the #199 seed's node).
  const GONE = '0d3b3f382173a49eb0e3bb01ab2ea9b28601d9039e4bd52c55b91a8000cc092d';
  const goneRes = await page.request.get(BASE + '/api/nodes/' + GONE.slice(0, 11));
  const gone = await goneRes.json().catch(() => ({}));
  assert(goneRes.status() === 404 && gone.inactive_node && gone.inactive_node.public_key === GONE, `GET /api/nodes/${GONE.slice(0, 11)}: the inactive node (${goneRes.status()})`);
  await page.goto(BASE + '/#/nodes/' + GONE.slice(0, 11), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => /Inactive node/.test(document.body.textContent), null, { timeout: 10000 }).catch(() => {});
  const goneText = await page.evaluate(() => document.body.textContent);
  assert(/Inactive node/.test(goneText) && goneText.includes(GONE), 'its node page is the inactive page, with the full key');
  await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible', timeout: 15000 });
  await page.click('[data-testid="tm-toggle"]');
  await page.waitForFunction(() => /\d+ active/.test((document.querySelector('[data-testid="tm-counter"]') || {}).textContent || ''), null, { timeout: 8000 });
  assert(/^0 active/.test(await counter(page)) && await tmMarkers(page) === 0, `foreign hidden by default: ${await counter(page)}`);
  await page.click('.tm-foreign');
  await page.waitForFunction(() => !/^0 active/.test((document.querySelector('[data-testid="tm-counter"]') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const active = Number((await counter(page)).split(' ')[0].replace(/,/g, ''));
  assert(active > 0 && await tmMarkers(page) >= active, `real data with Foreign on: ${await counter(page)}, ${await tmMarkers(page)} markers`);
  // Dot size against the zoom: small at country zoom, bigger zoomed in.
  await page.evaluate(() => { window.__mc_map.setZoom(6, { animate: false }); }); // returns nothing: the map itself does not serialize
  await page.waitForTimeout(400);
  const far = await dotSizes(page);
  assert(far.plain >= 6 && far.plain <= 8, `zoom ${far.zoom}: dots ${far.plain} px wide (6-8)`);
  await page.evaluate(() => { window.__mc_map.setZoom(12, { animate: false }); }); // returns nothing: the map itself does not serialize
  await page.waitForTimeout(400);
  const near = await dotSizes(page);
  assert(near.plain > far.plain && near.plain <= 16, `zoom ${near.zoom}: dots ${near.plain} px wide (bigger, at most the static map's 16)`);
  assert(timeline.length === 1 && errors.length === 0, 'one request from the page, no errors');
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1038 M5 map time machine against ${BASE} ===`);
  try {
    for (const theme of ['light', 'dark']) {
      await walk(browser, 1280, 800, false, theme);
      await walk(browser, 375, 560, true, theme);
    }
    await deepLinks(browser);
    await playbackNavigation(browser);
    await offsetIndicators(browser);
    await otherTools(browser);
    await realEndpoint(browser);
  } catch (e) {
    failures++;
    console.log('  ❌ crashed: ' + (e && e.stack || e));
  }
  await browser.close();
  console.log(failures ? `\n${failures} failure(s)` : '\nAll passed');
  process.exit(failures ? 1 : 0);
})();
