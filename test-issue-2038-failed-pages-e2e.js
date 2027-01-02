#!/usr/bin/env node
/* Issue #2038 points 2-4 — a control that is drawn works, and a page that
 * failed says so in plain words and can be tried again.
 *
 *   P2. Packets on a phone: the top bar's Filters and Pause buttons are not
 *       drawn until the real ones exist; when drawn, Filters opens the bar.
 *   P3. Performance: a failed /api/perf says "could not be loaded" (no script
 *       error) with a 44 px "Try again"; a press asks once more (cache
 *       bypassed) and the page shows; the keyboard keeps its focus; a late
 *       failure never draws over another tab. Only the server block says
 *       so: the history and the overview that loaded are drawn (point 4).
 *   P4. Observers: a failed load says that once (not also "No MQTT sources
 *       reported yet" nor "Error loading observers") with "Try again".
 *   P5. Map, #/map?observer=<id> with both observer requests failing: the
 *       link's target is kept, and Try again with a real answer goes to it.
 *       A real answer without the observer ends the link (also the
 *       unscoped one after a failed scoped one): a later reload that holds
 *       it does not move the map. A visitor who moved the map after the
 *       failure keeps it where they put it.
 *   P6. Observers failed, then a region is picked: the failure and Try again
 *       stay, the pick asks for nothing, one press asks once and lists the
 *       region.
 *
 * Runs at 1280x800 (mouse) and 375x560 (touch, real taps), from a cold start.
 * Run: BASE_URL=http://localhost:18101 node test-issue-2038-failed-pages-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2038-failed-pages-e2e.js';

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function press(page, touch, selector) {
  const loc = page.locator(selector).first();
  if (touch) await loc.tap(); else await loc.click();
}

// state.mode: 'fail' answers 500, 'hold' keeps the request, 'ok' lets it through.
async function stub(page, paths, mode) {
  const state = { mode, held: [], count: 0 };
  await page.route((u) => paths.includes(new URL(u).pathname), (route) => {
    state.count++;
    if (state.mode === 'ok') return route.continue();
    if (state.mode === 'hold') { state.held.push(route); return; }
    return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
  });
  return state;
}

async function open(browser, vp) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('t2038b-seeded')) return;
    sessionStorage.setItem('t2038b-seeded', '1');
    localStorage.clear();
  });
  return { ctx, page, touch, errors };
}

const retryBox = (page, sel) => page.evaluate((s) => {
  const b = document.querySelector(s + ' .retry-notice-btn');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { h: r.height, w: r.width, text: b.textContent, notice: document.querySelector(s + ' .retry-notice-text').textContent };
}, sel);

async function scenarioPackets(browser, vp) {
  console.log(`\n── ${vp.name}: Packets top bar`);
  const { ctx, page, touch } = await open(browser, vp);
  const st = await stub(page, ['/api/packets', '/api/observers'], 'hold');
  await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  await step(`${vp.name} P2: while the first answers are held no Filters or Pause button is drawn that does nothing`, async () => {
    const info = await page.evaluate(() => [...document.querySelectorAll('.mpa-filters-mirror, .mpa-pause-mirror')]
      .filter((b) => b.offsetParent !== null).map((b) => b.className));
    if (info.length) {
      // drawn: then it must work
      await press(page, touch, '.mpa-filters-mirror');
      const open = await page.evaluate(() => !!document.querySelector('#pktFilters.filters-expanded'));
      assert(open, 'a Filters button is drawn but does nothing: ' + info.join(','));
    }
  });
  if (touch) {
    await step(`${vp.name} P2: once the answers are in, Filters is drawn and opens the bar`, async () => {
      st.mode = 'ok';
      for (const r of st.held.splice(0)) await r.continue().catch(() => {});
      await page.waitForSelector('.mpa-filters-mirror:visible');
      await press(page, touch, '.mpa-filters-mirror');
      await page.waitForSelector('#pktFilters.filters-expanded');
      const label = await page.textContent('.mpa-filters-mirror');
      assert(/▴/.test(label), 'label ' + label);
    });
  } else {
    await step(`${vp.name} P2: no top-bar mirrors on a wide screen`, async () => {
      st.mode = 'ok';
      for (const r of st.held.splice(0)) await r.continue().catch(() => {});
      await page.waitForSelector('#pktTable');
      const n = await page.evaluate(() => [...document.querySelectorAll('.mpa-filters-mirror')].filter((b) => b.offsetParent !== null).length);
      assert(n === 0, n + ' mirrors drawn');
    });
  }
  await ctx.close();
}

async function scenarioPerf(browser, vp) {
  console.log(`\n── ${vp.name}: Performance`);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/perf'], 'fail');
  // The WebSocket history needs two one-minute samples, which a server that
  // has just started does not have: answer with three, so this suite does not
  // depend on how long the server has been up.
  await page.route((u) => new URL(u).pathname === '/api/perf/ws-clients', (route) => {
    const now = Date.now();
    const samples = [2, 1, 0].map((i) => ({ t: new Date(now - i * 60000).toISOString(), clients: 1, peak: 1 }));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ intervalSec: 60, range: '24h', samples, persistence: { enabled: true, healthy: true } }) });
  });
  await page.goto(`${BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#perfContent .retry-notice-btn, #perfContent .retry-notice', { timeout: 8000 }).catch(() => {});
  await step(`${vp.name} P3: a failed answer says so in plain words, with a 44 px Try again`, async () => {
    const text = await page.evaluate(() => document.getElementById('perfContent').innerText);
    assert(!/Cannot|undefined|null|Error:/.test(text), 'raw error: ' + text);
    const b = await retryBox(page, '#perfContent');
    assert(b && /could not be loaded/.test(b.notice) && b.text === 'Try again', JSON.stringify(b));
    assert(b.h >= 44 && b.w >= 44, 'target ' + b.w + 'x' + b.h);
  });
  await step(`${vp.name} P3: only the server block fails; the history and the overview that loaded are drawn`, async () => {
    // /api/perf/ws-clients and /api/health answered: their parts must not
    // wait on /api/perf, nor be replaced by its notice.
    await page.waitForFunction(() => !/Loading history/.test(document.getElementById('wsHistoryContent').innerText), null, { timeout: 8000 });
    const got = await page.evaluate(() => ({
      history: document.getElementById('wsHistoryContent').innerText.trim(),
      overview: document.getElementById('perfOverview').innerText.trim(),
      historyNotice: !!document.querySelector('#wsHistoryContent .retry-notice, #perfOverview .retry-notice'),
    }));
    assert(/open now/.test(got.history), 'history: ' + got.history);
    assert(/Uptime/i.test(got.overview) && !/undefined|NaN/.test(got.overview), 'overview: ' + JSON.stringify(got.overview));
    assert(!got.historyNotice, 'the notice was drawn outside the server block');
  });
  await step(`${vp.name} P3: Try again asks again once, and a keyboard press keeps the focus on the next Try again`, async () => {
    await page.focus('#perfContent .retry-notice-btn');
    const before = st.count;
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => { const a = document.activeElement; return a && a.classList.contains('retry-notice-btn') && !a.disabled; }, null, { timeout: 5000 });
    const used = st.count - before;
    assert(used >= 1 && used <= 2, 'requests after one press: ' + used); // one retry (a 5 s tick may add one)
  });
  await step(`${vp.name} P3: when the answer works the page shows and the focus stays in the page`, async () => {
    st.mode = 'ok';
    await page.focus('#perfContent .retry-notice-btn');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('#perfContent .retry-notice') && /GOROUTINES|Go Runtime/.test(document.getElementById('perfContent').innerText), null, { timeout: 8000 });
    const inPage = await page.evaluate(() => document.activeElement && document.activeElement !== document.body);
    assert(inPage, 'the focus fell to the document');
  });
  await step(`${vp.name} P3: a late failure never draws over another tab`, async () => {
    st.mode = 'hold';
    await page.evaluate(() => { location.hash = '#/perf?x=1'; });
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesBody, #nodesLeft');
    st.mode = 'fail';
    for (const r of st.held.splice(0)) await r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }).catch(() => {});
    await page.waitForTimeout(600);
    const stray = await page.evaluate(() => !!document.querySelector('#app .retry-notice') || /performance data/.test(document.getElementById('app').innerText));
    assert(!stray, 'the perf failure was drawn on the Nodes page');
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

async function scenarioObservers(browser, vp) {
  console.log(`\n── ${vp.name}: Observers`);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/observers', '/api/mqtt/status'], 'fail');
  await page.goto(`${BASE}/#/observers`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#obsContent .retry-notice-btn', { timeout: 8000 }).catch(() => {});
  await step(`${vp.name} P4: a failed load says it once, in plain words, with Try again`, async () => {
    const text = await page.evaluate(() => document.querySelector('.observers-page').innerText);
    assert(!/No MQTT sources/.test(text), 'says no MQTT sources: ' + text.slice(0, 200));
    assert(!/Error loading observers/.test(text), 'raw error line');
    const b = await retryBox(page, '#obsContent');
    assert(b && /could not be loaded/.test(b.notice) && b.text === 'Try again', JSON.stringify(b));
    assert(b.h >= 44 && b.w >= 44, 'target ' + b.w + 'x' + b.h);
  });
  await step(`${vp.name} P4: Try again loads the list and keeps the keyboard in the page`, async () => {
    st.mode = 'ok';
    await page.focus('#obsContent .retry-notice-btn');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#obsTable', { timeout: 8000 });
    const inPage = await page.evaluate(() => document.activeElement && document.activeElement !== document.body);
    assert(inPage, 'the focus fell to the document');
  });
  await step(`${vp.name} P4: a pointer press on Try again works`, async () => {
    st.mode = 'fail';
    await page.evaluate(() => { document.querySelector('[data-action="obs-refresh"]')?.click(); });
    await page.waitForSelector('#obsContent .retry-notice-btn', { timeout: 8000 });
    st.mode = 'ok';
    await press(page, touch, '#obsContent .retry-notice-btn');
    await page.waitForSelector('#obsTable', { timeout: 8000 });
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// A region, by pill or, where the filter is a dropdown, by its checkbox.
async function pickRegion(page, touch, host, code) {
  const act = (loc) => (touch ? loc.tap() : loc.click());
  const pill = page.locator(`${host} button[data-region="${code}"]`);
  if (await pill.count() && await pill.first().isVisible()) return act(pill.first());
  await act(page.locator(`${host} .region-dropdown-trigger`));
  await act(page.locator(`${host} input[data-region="${code}"]`));
}

// P5: #/map?observer=<id> while both observer requests fail (the scoped one
// and the unscoped one that looks for the link's observer): the target of the
// link is kept, and Try again, once it gets a real answer, goes to it once.
async function scenarioMapObserverLink(browser, vp) {
  console.log(`\n── ${vp.name}: Map, ?observer= link, observers failing`);
  const list = (await (await fetch(`${BASE}/api/observers`)).json()).observers || [];
  const obs = list.find((o) => o && o.id && o.lat && o.lon);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/observers'], 'fail');
  const view = () => page.evaluate(() => { const m = window.__mc_map; if (!m) return null; const c = m.getCenter(); return { lat: c.lat, lng: c.lng, zoom: m.getZoom() }; });
  const atObserver = (v) => v && v.zoom === 14 && Math.abs(v.lat - obs.lat) < 0.01 && Math.abs(v.lng - obs.lon) < 0.01;
  await step(`${vp.name} P5: both observer requests fail: the notice shows, the map is not at the observer yet`, async () => {
    assert(obs, 'the fixture has no observer with a position (test setup)');
    await page.goto(`${BASE}/#/map?observer=${encodeURIComponent(obs.id)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mapLoadFailed .retry-notice-btn', { timeout: 10000 });
    assert(st.count >= 2, `${st.count} observer requests, want the scoped and the unscoped one (test setup)`);
    assert(/observers/.test(await page.textContent('#mapLoadFailed')), 'the notice does not name the observers');
    assert(!atObserver(await view()), 'the map went to the observer without its record: ' + JSON.stringify(await view()));
  });
  await step(`${vp.name} P5: Try again with a real answer goes to the link's observer`, async () => {
    st.mode = 'ok';
    await press(page, touch, '#mapLoadFailed .retry-notice-btn');
    await page.waitForFunction(() => !document.querySelector('#mapLoadFailed'), null, { timeout: 8000 });
    await page.waitForFunction((o) => {
      const m = window.__mc_map; if (!m) return false; const c = m.getCenter();
      return m.getZoom() === 14 && Math.abs(c.lat - o.lat) < 0.01 && Math.abs(c.lng - o.lon) < 0.01;
    }, { lat: obs.lat, lon: obs.lon }, { timeout: 5000 }).catch(() => {});
    assert(atObserver(await view()), `the map is at ${JSON.stringify(await view())}, not at the observer ${obs.lat},${obs.lon}`);
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// P5: the link is used once, after the first real answer. A real answer that
// does not hold the observer ends the link: a later reload that does hold it
// does not take the map there.
async function scenarioMapObserverLinkOnce(browser, vp) {
  console.log(`\n── ${vp.name}: Map, ?observer= link, a real answer without the observer`);
  const list = (await (await fetch(`${BASE}/api/observers`)).json()).observers || [];
  const obs = list.find((o) => o && o.id && o.lat && o.lon);
  const { ctx, page, errors } = await open(browser, vp);
  const st = { omit: true, count: 0 };
  await page.route((u) => new URL(u).pathname === '/api/observers', async (route) => {
    st.count++;
    if (!st.omit) return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.observers = (body.observers || []).filter((o) => String(o.id) !== String(obs.id));
    return route.fulfill({ response: res, json: body });
  });
  const atObserver = () => page.evaluate((o) => {
    const m = window.__mc_map; if (!m) return false; const c = m.getCenter();
    return m.getZoom() === 14 && Math.abs(c.lat - o.lat) < 0.01 && Math.abs(c.lng - o.lon) < 0.01;
  }, { lat: obs.lat, lon: obs.lon });
  await step(`${vp.name} P5: after a real answer without the observer, a later reload with it does not move the map`, async () => {
    assert(obs, 'the fixture has no observer with a position (test setup)');
    await page.goto(`${BASE}/#/map?observer=${encodeURIComponent(obs.id)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#leaflet-map[data-loaded="true"]', { timeout: 10000 });
    assert(!(await page.$('#mapLoadFailed')), 'a notice was drawn for a real answer');
    assert(!(await atObserver()), 'the map went to an observer the answer did not hold');
    st.omit = false;
    const before = st.count;
    await reloadMapData(page);
    for (let i = 0; i < 250 && st.count === before; i++) await page.waitForTimeout(20);
    assert(st.count > before, 'the reload asked for no observers (test setup)');
    await page.waitForTimeout(800); // the link's move and popup (500 ms) would have come by now
    assert(!(await atObserver()), 'a later reload took the map to the link\'s observer');
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// A later reload of the map's data, as an ADVERT batch or a filter starts one
// (here the last-heard filter), with the client cache dropped.
const reloadMapData = (page) => page.evaluate(() => {
  invalidateApiCache('/observers'); invalidateApiCache('/nodes');
  const sel = document.getElementById('mcLastHeard');
  sel.value = [...sel.options].map((o) => o.value).find((v) => v !== sel.value);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
});

// P5: the link waits for Try again only while nobody moves the map, and only
// while both observer requests failed.
async function scenarioMapObserverLinkWaits(browser, vp) {
  console.log(`\n── ${vp.name}: Map, ?observer= link: who ends the wait`);
  const list = (await (await fetch(`${BASE}/api/observers`)).json()).observers || [];
  const obs = list.find((o) => o && o.id && o.lat && o.lon);
  const atObserver = (page) => page.evaluate((o) => {
    const m = window.__mc_map; if (!m) return false; const c = m.getCenter();
    return m.getZoom() === 14 && Math.abs(c.lat - o.lat) < 0.01 && Math.abs(c.lng - o.lon) < 0.01;
  }, { lat: obs.lat, lon: obs.lon });
  // answers: one entry per request in order ('fail', 'omit' = without the
  // observer); every later request gets the real list.
  const openWith = async (answers) => {
    const o = await open(browser, vp);
    const st = { count: 0 };
    await o.page.route((u) => new URL(u).pathname === '/api/observers', async (route) => {
      const a = answers[st.count++];
      if (a === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
      if (a !== 'omit') return route.continue();
      const res = await route.fetch();
      const body = await res.json();
      body.observers = (body.observers || []).filter((x) => String(x.id) !== String(obs.id));
      return route.fulfill({ response: res, json: body });
    });
    await o.page.goto(`${BASE}/#/map?observer=${encodeURIComponent(obs.id)}`, { waitUntil: 'domcontentloaded' });
    await o.page.waitForSelector('#mapLoadFailed .retry-notice-btn', { timeout: 10000 });
    return { ...o, st };
  };
  const laterReload = async (page, st) => {
    const before = st.count;
    await reloadMapData(page);
    for (let i = 0; i < 250 && st.count === before; i++) await page.waitForTimeout(20);
    assert(st.count > before, 'the reload asked for no observers (test setup)');
    await page.waitForTimeout(800); // the link's move and popup (500 ms) would have come by now
  };
  {
    const { ctx, page, st, errors } = await openWith(['fail', 'fail']);
    await step(`${vp.name} P5: a visitor who moved the map after the failure keeps it where they put it`, async () => {
      assert(obs, 'the fixture has no observer with a position (test setup)');
      const box = await page.locator('#leaflet-map').boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height * 0.6;
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x - 90, y - 30, { steps: 6 }); await page.mouse.up();
      await page.waitForTimeout(400); // the drag's inertia ends
      const moved = await page.evaluate(() => { const c = window.__mc_map.getCenter(); return { lat: c.lat, lng: c.lng, zoom: window.__mc_map.getZoom() }; });
      await laterReload(page, st);
      assert(!(await atObserver(page)), 'a later reload took the map from the visitor to the link\'s observer');
      const now = await page.evaluate(() => { const c = window.__mc_map.getCenter(); return { lat: c.lat, lng: c.lng, zoom: window.__mc_map.getZoom() }; });
      // The place is compared in pixels at the current zoom: a reload may
      // snap the map to a whole pixel (up to half a pixel), never more.
      const px = await page.evaluate((m) => {
        const map = window.__mc_map, z = map.getZoom(), c = map.getCenter();
        return map.project(c, z).distanceTo(map.project(L.latLng(m.lat, m.lng), z));
      }, moved);
      assert(now.zoom === moved.zoom && px <= 0.5,
        `the map moved ${px.toFixed(3)} px from ${JSON.stringify(moved)} to ${JSON.stringify(now)}`);
    });
    await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
    await ctx.close();
  }
  {
    const { ctx, page, st, errors } = await openWith(['fail', 'omit']);
    await step(`${vp.name} P5: the scoped request fails, the unscoped one answers without the observer: the link ends`, async () => {
      assert(st.count >= 2, `${st.count} observer requests (test setup)`);
      await laterReload(page, st);
      assert(!(await atObserver(page)), 'a later reload went to the observer after a real answer without it');
    });
    await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
    await ctx.close();
  }
}

// P6: Observers failed; a region is picked. The failure and its Try again stay
// (no "No observers found." without a request, and picking a region asks for
// nothing); one press of Try again then asks once and lists that region.
async function scenarioObserversRegion(browser, vp) {
  console.log(`\n── ${vp.name}: Observers failed, then a region picked`);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/observers', '/api/mqtt/status'], 'fail');
  let listAsked = 0;
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/observers') listAsked++; });
  await page.goto(`${BASE}/#/observers`, { waitUntil: 'domcontentloaded' });
  await step(`${vp.name} P6: after a region is picked the failure and Try again stay`, async () => {
    await page.waitForSelector('#obsContent .retry-notice-btn', { timeout: 8000 });
    await page.waitForSelector('#obsRegionFilter [data-region="SJC"]', { state: 'attached' });
    const before = listAsked;
    await pickRegion(page, touch, '#obsRegionFilter', 'SJC');
    await page.waitForFunction(() => window.RegionFilter && (window.RegionFilter.getSelected() || []).includes('SJC'));
    await page.waitForTimeout(300); // a render the pick caused has happened by now
    const text = await page.evaluate(() => document.getElementById('obsContent').innerText);
    assert(!/No observers found/.test(text), 'the failure became an empty list: ' + text.slice(0, 120));
    const b = await retryBox(page, '#obsContent');
    assert(b && /could not be loaded/.test(b.notice) && b.text === 'Try again', 'notice gone: ' + JSON.stringify(b));
    assert(listAsked === before, `${listAsked - before} requests for picking a region`);
  });
  await step(`${vp.name} P6: one press of Try again asks once and lists the region`, async () => {
    st.mode = 'ok';
    const before = listAsked;
    await press(page, touch, '#obsContent .retry-notice-btn');
    await page.waitForSelector('#obsTable tbody tr', { timeout: 8000 });
    await page.waitForTimeout(300); // a second request would have been sent by now
    assert(listAsked - before === 1, `${listAsked - before} requests for one press`);
    // The IATA column is hidden on a phone: the rows' observers are looked up.
    const iataOf = new Map(((await (await fetch(`${BASE}/api/observers`)).json()).observers || []).map((o) => [String(o.id), o.iata]));
    const ids = await page.evaluate(() => [...document.querySelectorAll('#obsTable tbody tr[data-observer-id]')].map((tr) => tr.getAttribute('data-observer-id')));
    const iatas = ids.map((id) => iataOf.get(id));
    assert(ids.length && iatas.every((c) => c === 'SJC'), 'rows outside SJC: ' + JSON.stringify(iatas));
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`); process.exit(1); }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`=== #2038 Failed pages and waiting controls, against ${BASE} ===`);
  const vps = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true },
  ];
  try {
    for (const vp of vps) { await scenarioPackets(browser, vp); await scenarioPerf(browser, vp); await scenarioObservers(browser, vp); await scenarioMapObserverLink(browser, vp); await scenarioMapObserverLinkOnce(browser, vp); await scenarioMapObserverLinkWaits(browser, vp); await scenarioObserversRegion(browser, vp); }
  } catch (e) { failures++; console.error('  FAIL: ' + e.message.split('\n')[0]); }
  finally { await browser.close(); }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
