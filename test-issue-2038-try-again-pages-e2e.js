#!/usr/bin/env node
/* Issue #2038 points 5-6 — a page that failed to load says so in plain words
 * and can be tried again: the Map, the tool pages (New Nodes, Node Changes,
 * Network Digest, Position Gaps, GPS Sanity, Path Inspector), Compare, Ping
 * Scores, Reach rank, Audio Lab and the Analytics tabs.
 *
 * Every page: the failed answer is a 500; the page shows ONE plain line (no
 * "API 500", no script error) with the shared "Try again" of 44 px or more;
 * one real press (mouse click, or a tap on the phone) asks the server once
 * more; when the answer works the notice is gone and the page shows. Analytics
 * adds: a keyboard press keeps the focus in the page, and a failure that comes
 * after the visitor changed tab (or left the page) draws nothing.
 *
 * Point 4: on the Map a failed observer list still shows the nodes and the
 * notice names the observers. Compare in reference mode shows the server's
 * own words only for a refused request (400); a 500 with a JSON error body
 * is a failed load with "Try again". Path Inspector's 503 keeps "Service
 * warming up". A keyboard retry never takes a focus the visitor has moved,
 * and leaves no flag on #app (Ping Scores) or #compareContent.
 *
 * Runs at 1280x800 (mouse) and 375x560 (touch, real taps), from a cold start.
 * Run: BASE_URL=http://localhost:17401 node test-issue-2038-try-again-pages-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2038-try-again-pages-e2e.js';

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const RAW = /API \d{3}|Failed to load|Error loading|Error:|undefined|Cannot |HTTP \d{3}|\/api\//;

// What fails. state.mode: 'fail' answers 500, 'hold' keeps the request,
// 'ok' lets it through. A request matches when its path equals or starts
// with one of `paths` (a trailing "/" or "*" means "starts with").
async function stub(page, paths, mode, opts = {}) {
  const state = { mode, held: [], count: 0 };
  const match = (p) => paths.some((x) => (x.endsWith('*') ? p.startsWith(x.slice(0, -1)) : p === x));
  await page.route((u) => match(new URL(u).pathname), (route) => {
    state.count++;
    if (state.mode === 'ok') return route.continue();
    if (state.mode === 'hold') { state.held.push(route); return; }
    return route.fulfill({ status: opts.status || 500, contentType: 'application/json', body: opts.body || '{"error":"x"}' });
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
    if (sessionStorage.getItem('t2038c-seeded')) return;
    sessionStorage.setItem('t2038c-seeded', '1');
    localStorage.clear();
  });
  return { ctx, page, touch, errors };
}

async function press(page, touch, selector) {
  const loc = page.locator(selector).first();
  if (touch) await loc.tap(); else await loc.click();
}

const noticeIn = (page, scope) => page.evaluate((s) => {
  const root = document.querySelector(s) || document;
  const b = root.querySelector('.retry-notice-btn');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  const t = (b.closest('.retry-notice') || root).querySelector('.retry-notice-text');
  return { h: r.height, w: r.width, label: b.textContent, text: t ? t.textContent : '', page: document.body.innerText };
}, scope);

// The pages outside Analytics.
const PAGES = [
  { name: 'Map', hash: '#/map', paths: ['/api/nodes'], scope: '#mapLoadFailed', wait: '#mapLoadFailed .retry-notice-btn', says: /^The nodes on the map could not be loaded\.$/,
    ok: () => !document.querySelector('#mapLoadFailed') && document.getElementById('leaflet-map').getAttribute('data-loaded') === 'true' },
  // Point 4: only the observers fail. The nodes that came in are drawn, and
  // the notice names the observers, not the nodes.
  { name: 'Map (observers)', hash: '#/map', paths: ['/api/observers'], scope: '#mapLoadFailed', wait: '#mapLoadFailed .retry-notice-btn', says: /^The observers on the map could not be loaded\.$/,
    during: () => window._mapDrawnMarkers().length > 0,
    ok: () => !document.querySelector('#mapLoadFailed') && document.getElementById('leaflet-map').getAttribute('data-loaded') === 'true' && window._mapDrawnMarkers().length > 0 },
  { name: 'New Nodes', hash: '#/tools/new-nodes', paths: ['/api/analytics/new-nodes'], scope: '#new-nodes-table-wrap', says: /new nodes could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && !!document.querySelector('#new-nodes-table-wrap table') },
  { name: 'Node Changes', hash: '#/tools/node-changes', paths: ['/api/analytics/node-changes'], scope: '#node-changes-table-wrap', says: /node changes could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && !/Loading/.test(document.getElementById('node-changes-table-wrap').innerText) },
  { name: 'Network Digest', hash: '#/tools/network-digest', paths: ['/api/analytics/network-digest'], scope: '#network-digest-content', says: /network digest could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('network-digest-content').innerText.length > 30 },
  { name: 'Position Gaps', hash: '#/tools/position-gaps', paths: ['/api/analytics/areas'], scope: '#position-gaps-content', says: /position gaps could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('position-gaps-content').innerText.length > 30 },
  { name: 'GPS Sanity', hash: '#/tools/gps-sanity', paths: ['/api/analytics/gps-sanity'], scope: '#gps-sanity-content', says: /GPS sanity data could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('gps-sanity-content').innerText.length > 10 },
  { name: 'Path Inspector', hash: '#/tools/path-inspector?prefixes=2073', paths: ['/api/paths/inspect'], scope: '#path-inspector-results', says: /path candidates could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('path-inspector-results').innerText.length > 5 },
  { name: 'Ping Scores', hash: '#/ping-scores', paths: ['/api/ping-scores'], scope: '#app', says: /ping scores could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('app').innerText.length > 40 },
  { name: 'Reach rank', hash: '#/reach-rank', paths: ['/api/reach-rank'], scope: '#rrError', says: /leaderboard could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.querySelectorAll('#rrRows tr').length > 0 && !/unavailable/.test(document.getElementById('rrRows').innerText) },
  { name: 'Audio Lab', hash: '#/audio-lab', paths: ['/api/audio-lab/buckets'], scope: '#alabSidebar', says: /packets could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('alabSidebar').innerText.length > 5 },
  { name: 'Compare (packets)', hash: '#/compare?a={A}&b={B}', paths: ['/api/packets'], scope: '#compareContent', says: /packets could not be compared/,
    ok: () => !document.querySelector('.retry-notice') && document.getElementById('compareContent').innerText.length > 20 },
  // The server's own 500 carries a JSON error (observer_comparison.go): it is
  // a failed load, not words to show.
  { name: 'Compare (reference)', hash: '#/compare?mode=ref&ref={A}', paths: ['/api/analytics/observer-comparison'], body: '{"error":"database is locked"}',
    scope: '#compareContent', says: /^The comparison could not be loaded\.$/,
    during: () => !/database is locked/.test(document.getElementById('app').innerText),
    ok: () => !document.querySelector('.retry-notice') && !!document.querySelector('#compareContent table') },
  { name: 'Compare (observers)', hash: '#/compare', paths: ['/api/observers'], scope: '#compareControls', says: /observers could not be loaded/,
    ok: () => !document.querySelector('.retry-notice') && !!document.querySelector('#compareControls select') },
];

// A refused reference comparison (400) keeps the server's own words and has
// no Try again: asking again would be refused again.
async function scenarioCompareRefused(browser, vp, ids) {
  const { ctx, page, errors } = await open(browser, vp);
  await stub(page, ['/api/analytics/observer-comparison'], 'fail', { status: 400, body: '{"error":"too many observers: 99 requested, 50 max"}' });
  await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(ids[0])}`, { waitUntil: 'domcontentloaded' });
  await step(`${vp.name} Compare (reference): a refused request (400) shows the server's words, with no Try again`, async () => {
    await page.waitForFunction(() => /too many observers/.test(document.getElementById('compareContent').innerText), null, { timeout: 12000 });
    const btn = await page.evaluate(() => document.querySelectorAll('#compareContent .retry-notice-btn').length);
    assert(btn === 0, btn + ' Try again buttons');
    assert(!errors.length, errors.join(' | '));
  });
  await ctx.close();
}

// Path Inspector: a 503 while the server warms up keeps its own words, with
// "Try again".
async function scenarioPathWarming(browser, vp) {
  const { ctx, page, errors } = await open(browser, vp);
  await stub(page, ['/api/paths/inspect'], 'fail', { status: 503, body: '{"error":"warming up"}' });
  await page.goto(`${BASE}/#/tools/path-inspector?prefixes=2073`, { waitUntil: 'domcontentloaded' });
  await step(`${vp.name} Path Inspector: a 503 says the service is warming up, with Try again`, async () => {
    await page.waitForSelector('#path-inspector-results .retry-notice-btn', { timeout: 12000 });
    const b = await noticeIn(page, '#path-inspector-results');
    assert(b.text === 'Service warming up, retry in a few seconds.', 'text: ' + b.text);
    assert(b.label === 'Try again', 'label ' + b.label);
    assert(!errors.length, errors.join(' | '));
  });
  await ctx.close();
}

async function observerIds() {
  const r = await fetch(BASE + '/api/observers');
  const j = await r.json();
  return j.observers.slice(0, 2).map((o) => o.id);
}

async function scenarioPage(browser, vp, spec, ids) {
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, spec.paths, 'fail', { body: spec.body });
  const hash = spec.hash.replace('{A}', encodeURIComponent(ids[0])).replace('{B}', encodeURIComponent(ids[1]));
  await page.goto(`${BASE}/${hash}`, { waitUntil: 'domcontentloaded' });
  const sel = (spec.wait || `${spec.scope} .retry-notice-btn`);
  await page.waitForSelector(sel, { timeout: 12000 }).catch(() => {});
  await step(`${vp.name} ${spec.name}: a failed load says so in plain words, with a 44 px Try again`, async () => {
    const b = await noticeIn(page, spec.scope);
    assert(b, 'no Try again drawn');
    assert(spec.says.test(b.text), 'text: ' + b.text);
    assert(b.label === 'Try again', 'label ' + b.label);
    assert(b.h >= 44 && b.w >= 44, 'target ' + b.w + 'x' + b.h);
    const raw = RAW.exec(b.text);
    assert(!raw, 'raw wording in the notice: ' + b.text);
    const pageText = await page.evaluate(() => document.getElementById('app').innerText);
    const old = /API \d{3}|Failed to load|Error loading|Error:/.exec(pageText);
    assert(!old, 'raw wording on the page: ' + (old && old[0]));
    if (spec.during) assert(await page.evaluate(spec.during), 'what did load is not shown beside the notice');
  });
  await step(`${vp.name} ${spec.name}: one real press asks the server once more`, async () => {
    const before = st.count;
    await press(page, touch, sel);
    await page.waitForFunction((s) => { const b = document.querySelector(s); return b && !b.disabled; }, sel, { timeout: 8000 });
    const used = st.count - before;
    assert(used >= 1 && used <= 3, 'requests after one press: ' + used);
    assert(!!(await noticeIn(page, spec.scope)), 'the notice is gone though the answer failed again');
  });
  await step(`${vp.name} ${spec.name}: when the answer works the notice goes and the page shows`, async () => {
    st.mode = 'ok';
    await press(page, touch, sel);
    await page.waitForFunction(spec.ok, null, { timeout: 12000 });
  });
  await step(`${vp.name} ${spec.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// The Analytics tabs: [tab, paths that fail, text the notice says].
const TABS = [
  ['overview', ['/api/analytics/*'], /analytics could not be loaded/],
  ['rf', ['/api/analytics/*'], /analytics could not be loaded/],
  ['topology', ['/api/analytics/*'], /analytics could not be loaded/],
  ['channels', ['/api/analytics/*'], /analytics could not be loaded/],
  ['hashsizes', ['/api/analytics/*'], /analytics could not be loaded/],
  ['collisions', ['/api/analytics/*'], /analytics could not be loaded/],
  ['subpaths', ['/api/analytics/*'], /subpath data could not be loaded/],
  ['nodes', ['/api/nodes', '/api/nodes/*', '/api/observers'], /node analytics could not be loaded/],
  ['repeater-metrics', ['/api/nodes', '/api/nodes/*', '/api/observers'], /repeater metrics could not be loaded/],
  ['distance', ['/api/analytics/*'], /distance analytics could not be loaded/],
  ['neighbor-graph', ['/api/analytics/*'], /neighbor graph could not be loaded/],
  ['rf-health', ['/api/observers', '/api/observers/*'], /RF health data could not be loaded/],
  ['clock-health', ['/api/nodes/clock-skew'], /clock health data could not be loaded/],
  ['roles', ['/api/analytics/*'], /roles could not be loaded/],
  ['advert-intervals', ['/api/analytics/*'], /advert intervals could not be loaded/],
  ['foreign-traffic', ['/api/analytics/*', '/api/nodes', '/api/nodes/*'], /repeater relay stats could not be loaded/],
  ['wardriving', ['/api/analytics/*'], /wardriving stats could not be loaded/],
  ['areas', ['/api/analytics/*'], /area analytics could not be loaded/],
  ['hardware', ['/api/analytics/*'], /station analytics/],
  ['power', ['/api/analytics/*'], /station analytics/],
  ['requests', ['/api/analytics/*'], /request statistics/],
  ['prefix-tool', ['/api/nodes', '/api/nodes/*'], /node list could not be loaded/],
];

async function scenarioTabs(browser, vp) {
  console.log(`\n── ${vp.name}: Analytics tabs`);
  for (const [tab, paths, says] of TABS) {
    const { ctx, page, touch, errors } = await open(browser, vp);
    const st = await stub(page, paths, 'fail');
    await page.goto(`${BASE}/#/analytics?tab=${tab}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#analyticsContent .retry-notice-btn', { timeout: 12000 }).catch(() => {});
    await step(`${vp.name} tab ${tab}: plain words, 44 px Try again, no raw error`, async () => {
      const b = await noticeIn(page, '#analyticsContent');
      assert(b, 'no Try again drawn: ' + (await page.evaluate(() => document.getElementById('analyticsContent').innerText.slice(0, 120))));
      assert(says.test(b.text), 'text: ' + b.text);
      assert(b.label === 'Try again' && b.h >= 44 && b.w >= 44, `button ${b.label} ${b.w}x${b.h}`);
      const content = await page.evaluate(() => document.getElementById('analyticsContent').innerText);
      assert(!RAW.test(content), 'raw wording: ' + content.slice(0, 160));
    });
    await step(`${vp.name} tab ${tab}: a press asks again; when it works the tab shows`, async () => {
      const before = st.count;
      await press(page, touch, '#analyticsContent .retry-notice-btn');
      await page.waitForFunction(() => { const b = document.querySelector('#analyticsContent .retry-notice-btn'); return b && !b.disabled; }, null, { timeout: 12000 });
      assert(st.count > before, 'the press asked nothing');
      st.mode = 'ok';
      await press(page, touch, '#analyticsContent .retry-notice-btn');
      await page.waitForFunction(() => !document.querySelector('#analyticsContent .retry-notice') && document.getElementById('analyticsContent').innerText.trim().length > 20, null, { timeout: 15000 });
    });
    await step(`${vp.name} tab ${tab}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
    await ctx.close();
  }

  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/analytics/*'], 'fail');
  await page.goto(`${BASE}/#/analytics?tab=roles`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#analyticsContent .retry-notice-btn', { timeout: 12000 });
  await step(`${vp.name} tabs: a keyboard press keeps the focus on the next Try again, then in the page`, async () => {
    await page.focus('#analyticsContent .retry-notice-btn');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => { const a = document.activeElement; return a && a.classList.contains('retry-notice-btn') && !a.disabled; }, null, { timeout: 8000 });
    st.mode = 'ok';
    await page.keyboard.press('Enter');
    // The notice goes when the tab starts drawing; the focus lands when it is drawn.
    await page.waitForFunction(() => !document.querySelector('#analyticsContent .retry-notice'), null, { timeout: 12000 });
    const landed = await page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 8000 }).then(() => true, () => false);
    assert(landed, 'the focus fell to the document');
  });
  await step(`${vp.name} tabs: a pointer press works while the keyboard was used before`, async () => {
    st.mode = 'fail';
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="advert-intervals"]').click());
    await page.waitForSelector('#analyticsContent .retry-notice-btn', { timeout: 12000 });
    st.mode = 'ok';
    await press(page, touch, '#analyticsContent .retry-notice-btn');
    await page.waitForFunction(() => !document.querySelector('#analyticsContent .retry-notice'), null, { timeout: 12000 });
  });
  await step(`${vp.name}: no page errors (keyboard)`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// A failure that comes after the visitor changed tab, or left the page, draws
// nothing. Repeater Metrics has no guard of its own: only _tabFailed's check
// that its tab is still the open one keeps it off the next tab.
async function scenarioLate(browser, vp) {
  console.log(`\n── ${vp.name}: late failure`);
  const { ctx, page, touch, errors } = await open(browser, vp);
  const st = await stub(page, ['/api/nodes', '/api/nodes/*', '/api/observers'], 'hold');
  await page.goto(`${BASE}/#/analytics?tab=repeater-metrics`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('.tab-btn[data-tab="roles"]'), null, { timeout: 10000 });
  await page.waitForFunction(() => /Loading|repeater/i.test(document.getElementById('analyticsContent').innerText), null, { timeout: 10000 });
  await page.waitForTimeout(500);
  await step(`${vp.name} late A: the failure of a tab that was left draws nothing on the next tab`, async () => {
    assert(st.held.length >= 1, 'the Repeater Metrics request is not held');
    st.mode = 'ok';
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="roles"]').click());
    await page.waitForFunction(() => document.querySelector('.tab-btn[data-tab="roles"].active') && document.getElementById('analyticsContent').innerText.length > 30 && !/Loading roles/.test(document.getElementById('analyticsContent').innerText), null, { timeout: 12000 });
    for (const r of st.held.splice(0)) await r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }).catch(() => {});
    await page.waitForTimeout(800);
    const stray = await page.evaluate(() => !!document.querySelector('#analyticsContent .retry-notice') || /repeater metrics could not/i.test(document.getElementById('analyticsContent').innerText));
    assert(!stray, 'the Repeater Metrics failure was drawn on the Roles tab');
  });
  await step(`${vp.name} late B: the failure of a page that was left draws nothing on the next page`, async () => {
    st.mode = 'hold';
    await page.evaluate(() => document.querySelector('.tab-btn[data-tab="repeater-metrics"]').click());
    await page.waitForTimeout(500);
    st.mode = 'ok';
    await page.evaluate(() => { location.hash = '#/observers'; });
    await page.waitForSelector('.observers-page, #obsContent', { timeout: 10000 });
    await page.waitForTimeout(500);
    for (const r of st.held.splice(0)) await r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }).catch(() => {});
    await page.waitForTimeout(800);
    const stray = await page.evaluate(() => /repeater metrics could not/i.test(document.getElementById('app').innerText));
    assert(!stray, 'a Repeater Metrics failure was drawn on another page');
  });
  await step(`${vp.name}: no page errors (late)`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// Clock health: a failed answer was read as "no clock skew data".
async function scenarioClock(browser, vp) {
  const { ctx, page } = await open(browser, vp);
  await stub(page, ['/api/nodes/clock-skew'], 'fail');
  await page.goto(`${BASE}/#/analytics?tab=clock-health`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#analyticsContent .retry-notice-btn', { timeout: 12000 }).catch(() => {});
  await step(`${vp.name} Clock health: a failed answer is not "no clock skew data"`, async () => {
    const t = await page.evaluate(() => document.getElementById('analyticsContent').innerText);
    assert(!/No clock skew data/.test(t), 'read as no data: ' + t.slice(0, 100));
    assert(/could not be loaded/.test(t), 'no failure line: ' + t.slice(0, 100));
  });
  await ctx.close();
}

// F7 (PR 2046 review): a keyboard retry never takes focus the visitor has
// moved, and leaves no flag behind on a host that outlives the page.
const FLAG = '__retryNoticeFocus';
async function keyboardPress(page, sel) {
  await page.waitForSelector(sel + ':not([disabled])', { timeout: 12000 });
  await page.focus(sel);
  await page.keyboard.press('Enter');
}
async function scenarioFocus(browser, vp, ids) {
  // Analytics: Try again by keyboard, then the visitor moves the focus to a
  // tab button before the answer comes. The answer works: the focus stays.
  {
    const { ctx, page, errors } = await open(browser, vp);
    const st = await stub(page, ['/api/nodes/clock-skew'], 'fail');
    await page.goto(`${BASE}/#/analytics?tab=clock-health`, { waitUntil: 'domcontentloaded' });
    await step(`${vp.name} Focus: a keyboard retry does not pull back a focus moved to a tab button`, async () => {
      await page.waitForSelector('#analyticsContent .retry-notice-btn', { timeout: 12000 });
      st.mode = 'hold';
      await keyboardPress(page, '#analyticsContent .retry-notice-btn');
      for (let i = 0; i < 80 && !st.held.length; i++) await page.waitForTimeout(100);
      assert(st.held.length, 'the retry sent no request');
      await page.focus('.tab-btn[data-tab="rf"]');
      st.mode = 'ok';
      for (const r of st.held.splice(0)) await r.continue().catch(() => {});
      await page.waitForFunction(() => !document.querySelector('#analyticsContent .retry-notice') && !/Loading clock/.test(document.getElementById('analyticsContent').innerText), null, { timeout: 12000 });
      await page.waitForTimeout(300);
      const a = await page.evaluate(() => { const e = document.activeElement; return e && (e.getAttribute('data-tab') || e.id || e.tagName); });
      assert(a === 'rf', 'the focus moved to ' + a);
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }
  // Ping Scores: a keyboard retry, and the visitor leaves before the answer.
  // Nothing is left on #app, which the next page reuses.
  {
    const { ctx, page } = await open(browser, vp);
    const st = await stub(page, ['/api/ping-scores'], 'fail');
    await page.goto(`${BASE}/#/ping-scores`, { waitUntil: 'domcontentloaded' });
    await step(`${vp.name} Focus: a keyboard retry on Ping Scores leaves no flag on #app after the visitor left`, async () => {
      await page.waitForSelector('#app .retry-notice-btn', { timeout: 12000 });
      // F8: the failure sits inside the page's own wrapper, under its heading.
      assert(await page.evaluate(() => !!document.querySelector('.ping-scores-page h2 + * .retry-notice')), 'the notice is not inside .ping-scores-page');
      st.mode = 'hold';
      await keyboardPress(page, '#app .retry-notice-btn');
      for (let i = 0; i < 80 && !st.held.length; i++) await page.waitForTimeout(100);
      assert(st.held.length, 'the retry sent no request');
      await page.evaluate(() => { location.hash = '#/nodes'; });
      await page.waitForFunction(() => /nodes/.test(location.hash) && !document.querySelector('.ping-scores-page'), null, { timeout: 8000 });
      st.mode = 'fail';
      for (const r of st.held.splice(0)) await r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }).catch(() => {});
      await page.waitForTimeout(800);
      const left = await page.evaluate((f) => !!document.getElementById('app')[f], FLAG);
      assert(!left, 'a focus flag was left on #app');
    });
    await ctx.close();
  }
  // Compare, reference mode: a keyboard retry that ends with the server's own
  // words (a refused request) leaves no flag on #compareContent.
  {
    const { ctx, page } = await open(browser, vp);
    const st = { status: 500 };
    await page.route((u) => new URL(u).pathname === '/api/analytics/observer-comparison', (route) =>
      route.fulfill({ status: st.status, contentType: 'application/json', body: st.status === 400 ? '{"error":"hours must be one of 1, 6, 24"}' : '{"error":"database is locked"}' }));
    await page.goto(`${BASE}/#/compare?mode=ref&ref=${encodeURIComponent(ids[0])}`, { waitUntil: 'domcontentloaded' });
    await step(`${vp.name} Focus: a Compare retry that ends with the server's words leaves no flag on #compareContent`, async () => {
      await page.waitForSelector('#compareContent .retry-notice-btn', { timeout: 12000 });
      st.status = 400;
      await keyboardPress(page, '#compareContent .retry-notice-btn');
      await page.waitForFunction(() => /hours must be one of/.test(document.getElementById('compareContent').innerText), null, { timeout: 8000 });
      const left = await page.evaluate((f) => !!document.getElementById('compareContent')[f], FLAG);
      assert(!left, 'a focus flag was left on #compareContent');
    });
    await ctx.close();
  }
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
  console.log(`=== #2038 Failed pages can be tried again (Map, tools, Analytics), against ${BASE} ===`);
  const vps = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true },
  ];
  try {
    const ids = await observerIds();
    for (const vp of vps) {
      console.log(`\n── ${vp.name}: pages`);
      for (const spec of PAGES) await scenarioPage(browser, vp, spec, ids);
      await scenarioCompareRefused(browser, vp, ids);
      await scenarioPathWarming(browser, vp);
      await scenarioFocus(browser, vp, ids);
      await scenarioTabs(browser, vp);
      await scenarioClock(browser, vp);
      await scenarioLate(browser, vp);
    }
  } catch (e) { failures++; console.error('  FAIL: ' + e.message.split('\n')[0]); }
  finally { await browser.close(); }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
