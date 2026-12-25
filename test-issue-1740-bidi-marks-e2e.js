/**
 * E2E (#1740): invisible direction marks in a name do not reach the page.
 *
 * Every JSON answer from /api/ and every WebSocket message is rewritten so
 * that node names get a U+202E (right-to-left override) after their third
 * character and observer names a stray U+2069 plus U+202E. At 1280x800 and
 * 375x560 (touch):
 *  - Nodes: the name cells hold no mark and show the name unturned.
 *  - Packets: the observer cells and the observer filter list hold no mark,
 *    while the cell's data-filter-value (read back into a filter expression)
 *    keeps the exact name with its marks (observer names come from
 *    /api/observers, so they carry the U+202E of a `name`).
 *  - Map: a node popup's heading holds no mark.
 *  - Live: feed rows of packets sent over the WebSocket hold no mark.
 * Places that do not use the global escapeHtml (path hops, Channels, ...) are
 * listed in the PR and not checked here.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1740-bidi-marks-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window'); // packet rows at any time after the freshen

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const RLO = '\u202E', PDI = '\u2069';
const MARK_RE = /[\u202A-\u202E\u2066-\u2069]/;
function mark(v, kind) { return (typeof v !== 'string' || v.length < 4) ? v : v.slice(0, 3) + (kind === 'obs' ? PDI + RLO : RLO) + v.slice(3); }
function walk(o) {
  if (Array.isArray(o)) { o.forEach(walk); return; }
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (typeof v === 'string') {
      if (k === 'name' || k === 'sender') o[k] = mark(v, 'node');
      else if (k === 'observer_name') o[k] = mark(v, 'obs');
    } else walk(v);
  }
}
function rewrite(text) { try { const j = JSON.parse(text); walk(j); return JSON.stringify(j); } catch (_) { return text; } }

async function open(browser, size, hash) {
  const ctx = await browser.newContext(size.w < 500
    ? { viewport: { width: size.w, height: size.h }, isMobile: true, hasTouch: true }
    : { viewport: { width: size.w, height: size.h } });
  await pinPacketsTimeWindow(ctx);
  await ctx.route(/\/api\//, async (route) => {
    const resp = await route.fetch();
    if (!(resp.headers()['content-type'] || '').includes('json')) return route.fulfill({ response: resp });
    return route.fulfill({ response: resp, body: rewrite(await resp.text()) });
  });
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => {
    sockets.push(ws);
    const server = ws.connectToServer();
    server.onMessage((m) => ws.send(typeof m === 'string' ? rewrite(m) : m));
    ws.onMessage((m) => server.send(m));
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/?r=' + Date.now() + hash, { waitUntil: 'domcontentloaded' });
  return { ctx, page, errors, sockets };
}

// Text of the matching elements, with the count of those that still hold a mark.
function texts(page, sel) {
  return page.$$eval(sel, (els, src) => {
    const re = new RegExp(src);
    const all = els.map(e => e.textContent);
    return { n: all.length, marked: all.filter(t => re.test(t)), all };
  }, MARK_RE.source);
}

(async () => {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const size of [{ w: 1280, h: 800 }, { w: 375, h: 560 }]) {
    const tag = size.w + 'x' + size.h;

    await step(tag + ' Nodes: name cells hold no direction mark', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/nodes');
      await page.waitForSelector('#nodesBody tr td strong', { timeout: 20000 });
      const r = await texts(page, '#nodesBody tr td strong');
      assert(r.n > 10, 'rows rendered: ' + r.n);
      assert(r.marked.length === 0, r.marked.length + ' names keep a mark: ' + JSON.stringify(r.marked.slice(0, 3)));
      assert(r.all.some(t => t.includes('KN6PLV-BrkOxfLA-Yebes')), 'the fixture name reads unturned');
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' Packets: observer cells clean, filter value exact', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/packets');
      await page.waitForSelector('#pktBody td.col-observer', { state: 'attached', timeout: 20000 });
      const r = await texts(page, '#pktBody td.col-observer');
      assert(r.n > 5, 'observer cells: ' + r.n);
      assert(r.marked.length === 0, r.marked.length + ' observer cells keep a mark: ' + JSON.stringify(r.marked.slice(0, 3)));
      const menu = await texts(page, '#observerMenu label.multi-select-item');
      assert(menu.n > 0 && menu.marked.length === 0, 'observer filter list: ' + menu.n + ' items, ' + menu.marked.length + ' marked');
      const values = await page.$$eval('#pktBody td.col-observer[data-filter-value]', els => els.map(e => e.getAttribute('data-filter-value')).filter(Boolean));
      assert(values.length > 0, 'filter values present');
      assert(values.every(v => MARK_RE.test(v)), 'the filter value keeps the exact name: ' + JSON.stringify(values.slice(0, 2)));
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' Map: a node popup heading holds no mark', async () => {
      const { ctx, page, errors } = await open(browser, size, '#/map?lat=37.8&lon=-122.27&zoom=11');
      await page.waitForSelector('.leaflet-marker-icon', { timeout: 20000 });
      await page.waitForFunction(() => document.querySelectorAll('.leaflet-marker-icon').length > 0);
      // Open the popup of the first marker inside the viewport.
      await page.evaluate(() => {
        const vw = innerWidth, vh = innerHeight;
        const m = Array.from(document.querySelectorAll('.leaflet-marker-icon')).find(e => {
          const b = e.getBoundingClientRect(); return b.width && b.left >= 0 && b.top >= 0 && b.right <= vw && b.bottom <= vh;
        }) || document.querySelector('.leaflet-marker-icon');
        m.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await page.waitForSelector('.leaflet-popup-content .map-popup h3', { timeout: 10000 });
      const r = await texts(page, '.leaflet-popup-content .map-popup h3');
      assert(r.n === 1 && r.all[0].trim().length > 0, 'popup heading: ' + JSON.stringify(r.all));
      assert(r.marked.length === 0, 'popup heading keeps a mark: ' + JSON.stringify(r.marked));
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });

    await step(tag + ' Live: feed rows of WebSocket packets hold no mark', async () => {
      const { ctx, page, errors, sockets } = await open(browser, size, '#/live?lat=37.8&lon=-122.27&zoom=10');
      await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
      const T = Date.now();
      for (let i = 0; i < 6; i++) {
        const adv = i % 2 === 0;
        sockets[sockets.length - 1].send(rewrite(JSON.stringify({ type: 'packet', data: {
          id: 1740000 + i, hash: ('1740' + i).padEnd(16, 'a'), observer_id: 'obs1740', observer_name: 'Observer Nord ' + i,
          snr: 5, rssi: -90, raw_hex: '15000102030405060708090a0b0c0d0e0f', timestamp: new Date(T - 1000 + i * 100).toISOString(),
          decoded: adv
            ? { header: { payloadTypeName: 'ADVERT' }, payload: { name: 'Repeater Syd ' + i, pubKey: ('ab' + i).padEnd(64, '0') }, path: { hops: [] } }
            : { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#e2e1740', sender: 'Sender Vest ' + i, text: 'hej ' + i }, path: { hops: [] } },
        } })));
      }
      await page.waitForFunction(() => /Syd 4/.test((document.getElementById('liveFeed') || {}).textContent || ''), null, { timeout: 15000 });
      const r = await texts(page, '#liveFeed .live-feed-item');
      assert(r.n >= 3, 'feed rows: ' + r.n);
      assert(r.marked.length === 0, r.marked.length + ' feed rows keep a mark: ' + JSON.stringify(r.marked.slice(0, 2)));
      assert(r.all.some(t => t.includes('Repeater Syd')), 'the advert name reads unturned');
      assert(errors.length === 0, 'page errors: ' + errors.join('; '));
      await ctx.close();
    });
  }
  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
