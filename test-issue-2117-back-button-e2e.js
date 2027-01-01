/**
 * E2E (#2117): the browser's Back closes what a tap on a list opened.
 *
 *  - Packets on a phone (the bottom sheet at 640 px and below, the
 *    slide-over up to 1023 px, so a phone turned on its side too): a tap on
 *    a row gives the sheet its own history entry. Back closes it and leaves
 *    the list as it was: the same address (filter), the same rows (the page
 *    is not mounted again) and the same place. Forward opens it again.
 *    Closing it with its close button, Escape or a swipe goes Back itself,
 *    so no extra step is left behind.
 *  - Channels, on a phone and on a computer: a channel opened from the list
 *    has its own entry, and Back returns to the list. Another channel picked
 *    beside the list on a computer replaces it (no step for each).
 *  - A link to a packet or a channel, a reload and the computer's packet
 *    pane keep today's history: the first Back from a link leaves the page.
 *
 * Every open is a real tap (touch at 375x667, 375x560 and 667x375) or a
 * real click (1280x800), every Back and Forward the browser's own
 * (page.goBack / page.goForward); the swipe down is a touch drag of pointer
 * events, as test-gestures-1062-e2e.js drives it.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2117-back-button-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
// A filter in the address that leaves enough rows to scroll: Back must
// bring it back. timeWindow=180, the longest a phone keeps, so the
// fixture's packets stay in the list while the suite runs.
const FILTER = 'filter=' + encodeURIComponent('type != TRACE');
const LIST = '#/packets?timeWindow=180&' + FILTER;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ✓ ' + name + ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A page at w x h (touch: a phone), started on Nodes, so the page before
// Packets or Channels is known. Live packets can be sent through `send`.
async function open(browser, w, h, touch) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  // Each fixture packet was heard once: a packet's detail gets a second
  // observation, so one can be picked in the sheet (the page then writes
  // ?obs= into the address itself). The list is not touched.
  await ctx.route(/\/api\/packets\/[0-9a-f]{16}(\?|$)/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const obs = body && body.observations;
    if (Array.isArray(obs) && obs.length === 1) obs.push(Object.assign({}, obs[0], { id: Number(obs[0].id) + 900000, observer_id: 'obs2117', observer_name: 'E2E-2117 second' }));
    await route.fulfill({ response: res, json: body });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.location.hash === '#/nodes' && document.querySelector('#app').children.length > 0);
  const send = (m) => { if (sockets.length) sockets[sockets.length - 1].send(JSON.stringify(m)); };
  return { ctx, page, errors, send, touch };
}

// What the Packets page shows now. `mark` is false once the page was
// mounted again (init draws a new #pktLeft).
function packetsState(page) {
  return page.evaluate(() => {
    const left = document.getElementById('pktLeft');
    // The place: the packet at the top of the list and where it is.
    let top = null;
    if (left) {
      const head = document.querySelector('#pktTable thead');
      const line = Math.max(left.getBoundingClientRect().top, head ? head.getBoundingClientRect().bottom : 0);
      for (const tr of document.querySelectorAll('#pktBody tr[data-hash]')) {
        const r = tr.getBoundingClientRect();
        if (r.bottom > line + 1) { top = { key: tr.dataset.hash, off: Math.round(r.top - line) }; break; }
      }
    }
    return {
      top,
      hash: location.hash,
      sheet: !!document.querySelector('#mobileDetailSheet.open'),
      slide: !!(window.SlideOver && window.SlideOver.isOpen()),
      mark: !!(left && left.dataset.e2e2117 === '1'),
      scrollTop: left ? left.scrollTop : null,
      length: history.length,
    };
  });
}

// Packets opened the way a link does it, from Nodes, scrolled part way and
// marked, so a second mount shows.
async function packetsList(s, scroll) {
  await s.page.evaluate((h) => { location.hash = h; }, LIST);
  await s.page.waitForSelector('#pktBody tr[data-action="select-hash"]');
  await s.page.waitForTimeout(300);
  // 'rows': the first row 40 px below the list's top (at 667x375 the filter
  // bar fills the list's first screen).
  await s.page.evaluate((y) => {
    const left = document.getElementById('pktLeft');
    left.dataset.e2e2117 = '1';
    if (y === 'rows') {
      const tr = document.querySelector('#pktBody tr[data-action="select-hash"]');
      y = left.scrollTop + tr.getBoundingClientRect().top - left.getBoundingClientRect().top - 40;
    }
    left.scrollTop = y;
  }, scroll || 0);
  await s.page.waitForTimeout(200);
  return packetsState(s.page);
}

// A real tap (or click) on the Time cell of a row in view; its hash.
async function tapRow(s, nth) {
  const pt = await s.page.evaluate((nth) => {
    const left = document.getElementById('pktLeft').getBoundingClientRect();
    const rows = [...document.querySelectorAll('#pktBody tr[data-action="select-hash"]')].filter((tr) => {
      const r = tr.querySelector('td.col-time').getBoundingClientRect();
      return r.top >= left.top + 40 && r.bottom <= left.bottom - 4;
    });
    const tr = rows[nth || 0];
    if (!tr) return null;
    const c = tr.querySelector('td.col-time').getBoundingClientRect();
    return { x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2), hash: tr.dataset.hash };
  }, nth);
  assert(pt, 'precondition: a packet row is in view');
  if (s.touch) await s.page.touchscreen.tap(pt.x, pt.y);
  else await s.page.mouse.click(pt.x, pt.y);
  await s.page.waitForFunction((h) => location.hash.indexOf('#/packets/' + h) === 0, pt.hash);
  return pt.hash;
}

async function tapSel(s, sel) {
  const c = await s.page.evaluate((sel) => {
    const el = [...document.querySelectorAll(sel)].find((e) => e.getBoundingClientRect().height > 0);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, sel);
  assert(c, 'precondition: ' + sel + ' is there');
  if (s.touch) await s.page.touchscreen.tap(c.x, c.y);
  else await s.page.mouse.click(c.x, c.y);
}

const settled = (page) => page.waitForTimeout(400);
// The sheet (or the slide-over) is open and drawn; the list under it is
// kept as page._under, the place Back must return to. (Opening can line up
// a packet half hidden at the top, as any redraw does since #1621.)
async function sheetOpen(page) {
  await page.waitForSelector('#mobileDetailSheet.open .detail-meta, #mobileDetailSheet.open .mobile-sheet-content > div', { state: 'attached' });
  await settled(page);
  page._under = await packetsState(page);
}
async function slideOpen(page) {
  await page.waitForSelector('.slide-over-panel .slide-over-close', { state: 'visible' });
  await settled(page);
  page._under = await packetsState(page);
}

// Back closed the sheet in place: the list's address, no sheet, the same
// page (mark) at the same place.
async function assertListKept(page, before, what) {
  await settled(page);
  const st = await packetsState(page);
  const under = page._under;
  assert(st.hash === before.hash, `${what}: the address is the list's (${before.hash}), not ${st.hash}`);
  assert(!st.sheet && !st.slide, `${what}: nothing is open (${JSON.stringify(st)})`);
  assert(st.mark, `${what}: the same rows, not the page mounted again`);
  assert(st.top && under.top && st.top.key === under.top.key && Math.abs(st.top.off - under.top.off) <= 1,
    `${what}: the same place, the same packet at the top (${JSON.stringify(under.top)} → ${JSON.stringify(st.top)})`);
}

async function assertOnNodes(page, what) {
  await page.waitForFunction(() => location.hash === '#/nodes', null, { timeout: 5000 }).catch(() => {});
  const st = await page.evaluate(() => ({ hash: location.hash, sheet: !!document.querySelector('#mobileDetailSheet.open'), slide: !!(window.SlideOver && window.SlideOver.isOpen()) }));
  assert(st.hash === '#/nodes', `${what}: Back leaves for the page before (#/nodes), not ${st.hash}`);
  assert(!st.sheet && !st.slide, `${what}: no packet sheet is left open on Nodes`);
}

// ---- Channels ----
function channelsState(page) {
  return page.evaluate(() => ({
    hash: location.hash,
    detail: !!document.querySelector('.ch-layout.ch-detail-open'),
    header: (document.querySelector('#chHeader .ch-header-text') || {}).textContent || '',
    mark: !!(document.querySelector('.ch-layout') && document.querySelector('.ch-layout').dataset.e2e2117 === '1'),
    length: history.length,
  }));
}

async function channelsList(s) {
  await s.page.evaluate(() => { location.hash = '#/channels'; });
  await s.page.waitForSelector('.ch-row[data-hash], .ch-item[data-hash]');
  await s.page.evaluate(() => { document.querySelector('.ch-layout').dataset.e2e2117 = '1'; });
  return channelsState(s.page);
}

async function tapChannel(s, hash) {
  const sel = `.ch-row[data-hash="${hash}"], .ch-item[data-hash="${hash}"]`;
  await tapSel(s, sel);
  await s.page.waitForFunction((h) => location.hash.split('?')[0] === '#/channels/' + encodeURIComponent(h), hash);
  await s.page.waitForTimeout(200);
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`#2117 Back closes what a tap on a list opened, against ${BASE}`);
  try {
    for (const [w, h] of [[375, 667], [375, 560]]) await step(`${w}x${h}: Back closes the packet sheet and keeps the filter, rows and place; a live packet changes nothing; Forward opens it again`, async () => {
      const s = await open(browser, w, h, true);
      try {
        const before = await packetsList(s, 200);
        assert(before.scrollTop > 100, `precondition: the list scrolls (${before.scrollTop})`);
        const hash = await tapRow(s, 1);
        await sheetOpen(s.page);
        const opened = await packetsState(s.page);
        assert(opened.length === before.length + 1, `the sheet has its own entry (${before.length} → ${opened.length})`);
        // A live packet arrives while the sheet is open.
        s.send({ type: 'packet', data: { packet: { id: 2117001, hash: '2117e2e000000001', payload_type: 4, route_type: 1, observer_id: 'obs2117', observer_name: 'E2E-2117', snr: 5, rssi: -90, raw_hex: '1100', timestamp: new Date().toISOString(), first_seen: new Date().toISOString(), decoded: { header: { payloadTypeName: 'ADVERT' }, payload: {}, path: { hops: [] } } } } });
        await settled(s.page);
        assert((await packetsState(s.page)).sheet, 'the sheet stays open when a live packet arrives');
        await s.page.goBack();
        await settled(s.page);
        await assertListKept(s.page, before, 'Back');
        await s.page.goForward();
        await sheetOpen(s.page);
        const fwd = await packetsState(s.page);
        assert(fwd.hash.indexOf('#/packets/' + hash) === 0 && fwd.sheet, `Forward opens the same packet again (${fwd.hash})`);
        assert(fwd.mark, 'Forward opens it on the same rows');
        await s.page.goBack();
        await settled(s.page);
        await assertListKept(s.page, before, 'Back after Forward');
        await s.page.goBack();
        await assertOnNodes(s.page, 'the next Back');
        assert(!s.errors.length, s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('375x667: the close button goes Back itself, so the next Back leaves Packets; a second quick tap on it does not leave', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const before = await packetsList(s, 150);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await tapSel(s, '#mobileDetailSheet.open #mobileSheetClose');
        await settled(s.page);
        await assertListKept(s.page, before, 'close button');
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back after the close button');
        // Two clicks on the close button in one task: one step back only.
        const before2 = await packetsList(s, 150);
        await tapRow(s, 2);
        await sheetOpen(s.page);
        await s.page.evaluate(() => { const b = document.getElementById('mobileSheetClose'); b.click(); b.click(); });
        await s.page.waitForTimeout(800);
        const st = await packetsState(s.page);
        assert(st.hash === before2.hash && st.mark, `a double close stays on the list (${st.hash})`);
        assert(!s.errors.length, s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('375x667: an observation picked in the sheet (the page writes the address) and Escape: still one step', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const before = await packetsList(s, 100);
        const hash = await tapRow(s, 0);
        await sheetOpen(s.page);
        const second = '#mobileDetailSheet.open .detail-obs-row:not(.observation-current)';
        await s.page.waitForSelector(second);
        await s.page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: 'center' }), second);
        const want = await s.page.$eval(second, (el) => el.dataset.obsId);
        await tapSel(s, second);
        await s.page.waitForFunction((id) => new RegExp('[?&]obs=' + id + '(&|$)').test(location.hash), want);
        const picked = await packetsState(s.page);
        assert(picked.hash.indexOf('#/packets/' + hash) === 0 && picked.length === before.length + 1, `the pick replaces the sheet's entry (${picked.hash}, ${picked.length})`);
        await s.page.goBack();
        await settled(s.page);
        await assertListKept(s.page, before, 'Back after a pick');
        await tapRow(s, 1);
        await sheetOpen(s.page);
        await s.page.keyboard.press('Escape');
        await settled(s.page);
        await assertListKept(s.page, before, 'Escape');
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back after Escape');
      } finally { await s.ctx.close(); }
    });

    await step('375x667: Forward, then Back while the packet is still loading: it does not open over the list', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const before = await packetsList(s, 0);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await s.page.goBack();
        await assertListKept(s.page, before, 'Back');
        // The packet answers late from now on (a slow phone).
        await s.page.route(/\/api\/packets\/[0-9a-f]{16}(\?|$)/, async (route) => { await new Promise((r) => setTimeout(r, 1200)); await route.fallback(); });
        await s.page.goForward();
        await s.page.goBack();
        await s.page.waitForTimeout(2000);
        const st = await packetsState(s.page);
        assert(st.hash === before.hash && !st.sheet && !st.slide && st.mark, `the list, nothing open (${JSON.stringify(st)})`);
        await s.page.goBack();
        await assertOnNodes(s.page, 'the next Back');
      } finally { await s.ctx.close(); }
    });

    await step('375x667: Clear Filters with the sheet open (a scripted click: the filter bar is under the sheet) leaves no dead step', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        await packetsList(s, 0);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await s.page.evaluate(() => document.getElementById('clearFiltersBtn').click());
        await s.page.waitForFunction(() => !/filter=/.test(location.hash) && !document.querySelector('#mobileDetailSheet.open'));
        await settled(s.page);
        const st = await packetsState(s.page);
        assert(/^#\/packets(\?|$)/.test(st.hash) && st.mark, `the cleared list on the same page (${JSON.stringify(st)})`);
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back after Clear Filters');
      } finally { await s.ctx.close(); }
    });

    await step('375x667: Back pressed twice quickly leaves Packets with nothing left open', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        await packetsList(s, 0);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await s.page.evaluate(() => { history.back(); history.back(); });
        await assertOnNodes(s.page, 'two quick Backs');
        await s.page.waitForTimeout(500);
        assert(!s.errors.length, s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('375x667: a theme change, a customizer redraw and a reload while the sheet is open; Back still returns to the list', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const before = await packetsList(s, 120);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        // Theme: the 300 ms theme-refresh redraws the rows.
        await s.page.evaluate(() => {
          document.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
          window.dispatchEvent(new CustomEvent('theme-changed'));
        });
        await s.page.waitForTimeout(600);
        assert((await packetsState(s.page)).sheet, 'the sheet stays open through a theme refresh');
        await s.page.goBack();
        await settled(s.page);
        await assertListKept(s.page, before, 'Back after a theme refresh');
        // The customizer's redraw (a hashchange on the same address) mounts
        // the page again, as today; Back then still lands on the list.
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await s.page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
        await s.page.waitForTimeout(800);
        await s.page.goBack();
        await s.page.waitForSelector('#pktBody tr[data-action="select-hash"]');
        await settled(s.page);
        let st = await packetsState(s.page);
        assert(st.hash === before.hash && !st.sheet && !st.slide, `Back after a redraw: the list (${st.hash}, sheet ${st.sheet})`);
        // A reload on the sheet's entry: Back lands on the list, the next leaves.
        await packetsList(s, 0);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await s.page.reload({ waitUntil: 'domcontentloaded' });
        await sheetOpen(s.page);
        await s.page.goBack();
        await s.page.waitForSelector('#pktBody tr[data-action="select-hash"]');
        await settled(s.page);
        st = await packetsState(s.page);
        assert(st.hash === before.hash && !st.sheet && !st.slide, `Back after a reload: the list (${st.hash}, sheet ${st.sheet})`);
      } finally { await s.ctx.close(); }
    });

    await step('375x667: a link to a packet opens it in its own entry as today: the first Back leaves the page', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const hash = await s.page.evaluate(() => fetch('/api/packets?limit=3').then((r) => r.json()).then((d) => (d.packets || d)[1].hash));
        await s.page.evaluate((h) => { location.hash = '#/packets/' + h; }, hash);
        await sheetOpen(s.page);
        const n = (await packetsState(s.page)).length;
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back from a link to a packet');
        // Straight from the address bar: one entry, no second one.
        const page2 = await s.ctx.newPage();
        await page2.goto(BASE + '/#/packets/' + hash, { waitUntil: 'domcontentloaded' });
        const len0 = await page2.evaluate(() => history.length);
        await sheetOpen(page2);
        await page2.waitForTimeout(300);
        const len = await page2.evaluate(() => history.length);
        assert(len === len0, `a cold link adds no entry (history.length ${len0} → ${len})`);
        assert(n >= 2, 'precondition');
      } finally { await s.ctx.close(); }
    });

    await step('375x667 → 667x375: the phone turned with the sheet open; Back closes it and keeps the list', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const before = await packetsList(s, 0);
        await tapRow(s, 0);
        await sheetOpen(s.page);
        await s.page.setViewportSize({ width: 667, height: 375 });
        await settled(s.page);
        await s.page.goBack();
        await settled(s.page);
        const st = await packetsState(s.page);
        assert(st.hash === before.hash && !st.sheet && !st.slide && st.mark, `Back after turning: ${JSON.stringify(st)}`);
        await s.page.goBack();
        await assertOnNodes(s.page, 'the next Back');
      } finally { await s.ctx.close(); }
    });

    await step('667x375 (phone on its side, slide-over): Back closes it, Forward opens it, its close button and a swipe down leave no step', async () => {
      const s = await open(browser, 667, 375, true);
      try {
        const before = await packetsList(s, 'rows');
        const hash = await tapRow(s, 0);
        await slideOpen(s.page);
        assert((await packetsState(s.page)).length === before.length + 1, 'the slide-over has its own entry');
        await s.page.goBack();
        await settled(s.page);
        await assertListKept(s.page, before, 'Back');
        await s.page.goForward();
        await slideOpen(s.page);
        assert((await packetsState(s.page)).hash.indexOf('#/packets/' + hash) === 0, 'Forward opens it again');
        await tapSel(s, '.slide-over-panel .slide-over-close');
        await settled(s.page);
        await assertListKept(s.page, before, 'close button');
        // A swipe down on the panel closes it too: a vertical touch drag of
        // pointer events through touch-gestures.js, as test-gestures-1062
        // drives it (Chromium takes a CDP touch drag as a scroll).
        await tapRow(s, 1);
        await slideOpen(s.page);
        await s.page.evaluate(async () => {
          const panel = document.querySelector('.slide-over-panel');
          const r = panel.querySelector('.slide-over-header').getBoundingClientRect();
          const x = Math.round(r.x + r.width / 2), y0 = Math.round(r.y + r.height / 2);
          const ev = (type, y) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
          const start = document.elementFromPoint(x, y0);
          start.dispatchEvent(ev('pointerdown', y0));
          for (let i = 1; i <= 8; i++) {
            (document.elementFromPoint(x, y0 + i * 20) || start).dispatchEvent(ev('pointermove', y0 + i * 20));
            await new Promise((res) => setTimeout(res, 16));
          }
          (document.elementFromPoint(x, y0 + 160) || start).dispatchEvent(ev('pointerup', y0 + 160));
        });
        await settled(s.page);
        await assertListKept(s.page, before, 'swipe down');
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back after the swipe');
      } finally { await s.ctx.close(); }
    });

    await step('667x375: View route from the slide-over, then Back from the map: the packet, then the list, then the page before (no dead step)', async () => {
      const s = await open(browser, 667, 375, true);
      try {
        const before = await packetsList(s, 'rows');
        // A packet with a path (the route button shows only then).
        let hash = null;
        for (let nth = 0; nth < 6 && !hash; nth++) {
          const h = await tapRow(s, nth);
          await slideOpen(s.page);
          await s.page.waitForSelector('.slide-over-panel .detail-meta', { state: 'attached' });
          if (await s.page.$('.slide-over-panel #viewRouteBtn')) hash = h;
          else { await s.page.goBack(); await settled(s.page); }
        }
        assert(hash, 'precondition: a packet with a route in the first rows');
        await s.page.evaluate(() => document.getElementById('viewRouteBtn').scrollIntoView({ block: 'center' }));
        await tapSel(s, '.slide-over-panel #viewRouteBtn');
        await s.page.waitForFunction(() => location.hash.startsWith('#/map'));
        await s.page.goBack();
        await s.page.waitForFunction(() => location.hash.startsWith('#/packets'));
        await settled(s.page);
        let st = await packetsState(s.page);
        assert(st.hash.indexOf('#/packets/' + hash) === 0, `Back from the map: the packet's entry (${st.hash})`);
        await s.page.goBack();
        await s.page.waitForSelector('#pktBody tr[data-action="select-hash"]');
        await settled(s.page);
        st = await packetsState(s.page);
        assert(st.hash === before.hash && !st.slide && !st.sheet, `then the list (${JSON.stringify(st)})`);
        await s.page.goBack();
        await assertOnNodes(s.page, 'then the page before');
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: the packet pane beside the list keeps today\'s history (no entry of its own)', async () => {
      const s = await open(browser, 1280, 800, false);
      try {
        const before = await packetsList(s, 0);
        await tapRow(s, 0);
        await s.page.waitForSelector('#pktRight:not(.empty) .detail-meta, #pktRight:not(.empty) .panel-close-btn');
        await tapRow(s, 2);
        await settled(s.page);
        assert((await packetsState(s.page)).length === before.length, 'no entry per packet picked in the pane');
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back with the pane open');
      } finally { await s.ctx.close(); }
    });

    for (const [w, h, touch] of [[375, 667, true], [375, 560, true], [1280, 800, false]]) {
      await step(`${w}x${h}: Back from a channel returns to the list; Forward opens it again`, async () => {
        const s = await open(browser, w, h, touch);
        try {
          const before = await channelsList(s);
          await tapChannel(s, '#chat');
          let st = await channelsState(s.page);
          assert(st.length === before.length + 1, `the channel has its own entry (${before.length} → ${st.length})`);
          if (w < 768) assert(st.detail, 'the channel is shown');
          await s.page.goBack();
          await settled(s.page);
          st = await channelsState(s.page);
          assert(st.hash === before.hash, `Back: the list's address (${st.hash})`);
          assert(!st.detail && st.header === 'Select a channel', `Back: the list, no channel (${JSON.stringify(st)})`);
          assert(st.mark, 'Back: the same page, not mounted again');
          await s.page.goForward();
          await s.page.waitForFunction(() => location.hash.split('?')[0] === '#/channels/%23chat');
          await s.page.waitForFunction(() => /chat/.test(document.querySelector('#chHeader .ch-header-text').textContent));
          st = await channelsState(s.page);
          assert(st.mark && (w >= 768 || st.detail), `Forward opens the channel again (${JSON.stringify(st)})`);
          await s.page.goBack();
          await settled(s.page);
          await s.page.goBack();
          await assertOnNodes(s.page, 'the next Back');
          assert(!s.errors.length, s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('375x667: the channel\'s own back arrow goes Back itself: the next Back leaves Channels', async () => {
      const s = await open(browser, 375, 667, true);
      try {
        const before = await channelsList(s);
        await tapChannel(s, '#chat');
        await tapSel(s, '.ch-layout.ch-detail-open .ch-back');
        await settled(s.page);
        const st = await channelsState(s.page);
        assert(st.hash === before.hash && !st.detail && st.mark, `the arrow shows the list (${JSON.stringify(st)})`);
        await s.page.goBack();
        await assertOnNodes(s.page, 'Back after the arrow');
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: a region picked while a channel is open; Back returns to the list with that region in the address', async () => {
      const s = await open(browser, 1280, 800, false);
      try {
        const before = await channelsList(s);
        assert(!/region=/.test(before.hash), `precondition: no region (${before.hash})`);
        await tapChannel(s, '#chat');
        await s.page.click('#chRegionFilter [data-region="SJC"]');
        await s.page.waitForFunction(() => window.RegionFilter.getRegionParam() === 'SJC' && /region=SJC/.test(location.hash));
        await settled(s.page);
        // The channel may not be heard in SJC: then it closes itself (Back).
        if (/^#\/channels\//.test(await s.page.evaluate(() => location.hash))) await s.page.goBack();
        await settled(s.page);
        const st = await channelsState(s.page);
        assert(st.hash === '#/channels?region=SJC' && st.mark && st.header === 'Select a channel', `the list, with the region of now (${JSON.stringify(st)})`);
        await s.page.goBack();
        await assertOnNodes(s.page, 'the next Back');
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: another channel beside the list replaces the entry; Back returns to the list', async () => {
      const s = await open(browser, 1280, 800, false);
      try {
        const before = await channelsList(s);
        await tapChannel(s, '#chat');
        await tapChannel(s, '#wardriving');
        await tapChannel(s, '#test');
        let st = await channelsState(s.page);
        assert(st.length === before.length + 1, `one entry for three channels (${before.length} → ${st.length})`);
        await s.page.goBack();
        await settled(s.page);
        st = await channelsState(s.page);
        assert(st.hash === before.hash && st.header === 'Select a channel' && st.mark, `Back: the list (${JSON.stringify(st)})`);
        await s.page.goForward();
        await s.page.waitForFunction(() => location.hash.split('?')[0] === '#/channels/%23test');
        await s.page.goBack();
        await settled(s.page);
        await s.page.goBack();
        await assertOnNodes(s.page, 'the next Back');
      } finally { await s.ctx.close(); }
    });

    for (const [w, h, touch] of [[375, 667, true], [1280, 800, false]]) {
      await step(`${w}x${h}: a link to a channel works as today: the first Back leaves the page`, async () => {
        const s = await open(browser, w, h, touch);
        try {
          await s.page.evaluate(() => { location.hash = '#/channels/' + encodeURIComponent('#chat'); });
          await s.page.waitForFunction(() => /chat/.test((document.querySelector('#chHeader .ch-header-text') || {}).textContent || ''));
          await s.page.waitForTimeout(300);
          if (!touch) await tapChannel(s, '#bot');
          await s.page.goBack();
          await assertOnNodes(s.page, 'Back from a link to a channel');
        } finally { await s.ctx.close(); }
      });
    }
  } finally {
    await browser.close();
  }
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
