#!/usr/bin/env node
'use strict';

// #1806 part B: the terminal feeling of MeshView Wire. The status line
// (receptions last hour, observers, last packet) moves with no request per
// packet; wall display (CSS layout plus the Fullscreen API, larger text,
// an exit in view, a screen wake lock); LIFTED lines; the Wire button on
// Live and "News from <kommune>" on the area page, only with the Wire on.
// /api/wire and /api/stats are stubbed in the server's shapes; the client
// config is the real one with wireEnabled set by the test.

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');
const { settledFeedHeight } = require('./tests/e2e-wire-feed');
installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const at = new Date(Date.now() - 3600 * 1000).toISOString();
const key = 'e'.repeat(64);
const liftedSince = new Date(Date.parse(at) - 2 * 3600 * 1000).toISOString().slice(0, 13) + ':00:00Z';
const lifted = { id: 'lift-1', kind: 'lifted', at, big: true, links: 9, since: liftedSince };
const story = { id: 'new-1', kind: 'new', at, big: false, publicKey: key, name: 'Hill' };

async function setup(page, opts) {
  const state = { wire: [], api: [], locks: 0 };
  await page.addInitScript(() => {
    // Record the wake lock the page takes and releases (Chromium has no
    // screen lock in a headless, insecure context).
    window.__wake = { requested: 0, released: 0 };
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
      request(type) {
        window.__wake.requested++;
        window.__wake.type = type;
        const handlers = [];
        return Promise.resolve({
          released: false,
          addEventListener(name, fn) { if (name === 'release') handlers.push(fn); },
          release() { window.__wake.released++; this.released = true; handlers.forEach(fn => fn()); return Promise.resolve(); },
        });
      },
    } });
  });
  page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/')) state.api.push(new URL(r.url()).pathname); });
  await page.route('**/api/config/client', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.wireEnabled = opts.on;
    return route.fulfill({ response, json: body });
  });
  await page.route('**/api/stats', route => route.fulfill({ json: { totalPackets: 42000, totalNodes: 2000, totalObservers: 37, packetsLastHour: 1412 } }));
  await page.route('**/api/wire?*', route => {
    state.wire.push(new URL(route.request().url()).searchParams);
    const answer = opts.answer ? opts.answer() : {};
    // The server sends the lines oldest first.
    if (answer.events) answer.events = answer.events.slice().sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
    if (answer.status) return route.fulfill({ status: answer.status, body: 'Bad gateway' });
    return route.fulfill({ json: { enabled: opts.on, dagi: opts.dagi === true, window: '24h', asOf: new Date().toISOString(), truncated: false, events: opts.events || [], ...answer } });
  });
  return state;
}

async function open(browser, mobile, opts) {
  const colorScheme = opts.scheme || (mobile ? 'light' : 'dark');
  const context = await browser.newContext(mobile
    ? { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, colorScheme, reducedMotion: 'reduce' }
    : { viewport: { width: 1280, height: 800 }, hasTouch: true, colorScheme, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const state = await setup(page, opts);
  return { context, page, errors, state };
}

const noSidewaysScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function statusAndLifted(browser, mobile) {
  const { context, page, errors, state } = await open(browser, mobile, { on: true, events: [story, lifted] });
  try {
    await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-list')?.textContent.includes('Lifted conditions'));
    // The phone shows the short form beside the title; the desktop the long one.
    const shown = mobile ? '.wire-pulse-short' : '.wire-pulse-long';
    const pulse = page.locator(shown);
    const first = mobile ? '1,412 rx/h · ' : '1,412 receptions last hour · 37 observers · ';
    await page.waitForFunction(([sel, text]) => document.querySelector(sel)?.textContent.startsWith(text), [shown, first]);
    assert.equal(await pulse.isVisible(), true);
    assert.equal(await page.locator(mobile ? '.wire-pulse-long' : '.wire-pulse-short').isVisible(), false);
    // "rx/h" is for the eye; a screen reader gets the words, on the phone only.
    assert.equal(await page.locator('.wire-pulse-short').getAttribute('aria-hidden'), 'true');
    assert.equal(await page.locator('.wire-pulse-spoken').evaluate((n) => getComputedStyle(n).display !== 'none'), mobile);
    assert.match(await page.locator('.wire-pulse-spoken').textContent(), /^1,412 receptions last hour, no packet yet$/);
    assert.match(await pulse.textContent(), mobile ? /no packet yet$/ : /waiting for a packet$/);
    const head = await page.locator('.wire-head').boundingBox();
    const title = await page.locator('.wire-head h2').boundingBox();
    assert(head.height <= title.height + 1, 'the status line costs the feed a row: ' + JSON.stringify({ head, title }));

    // A packet on the socket moves the line; 300 packets send no request
    // and the line is redrawn by its one-second timer, not per packet.
    const before = state.api.length;
    await page.evaluate(() => { for (let i = 0; i < 300; i++) wsListeners.forEach(fn => fn({ type: 'packet', data: {} })); });
    await page.waitForFunction(sel => / 0 s ago$/.test(document.querySelector(sel).textContent), shown);
    await page.waitForFunction(sel => / [1-9] s ago$/.test(document.querySelector(sel).textContent), shown, { timeout: 4000 });
    const moved = state.api.slice(before).filter(p => p !== '/api/wire' && p !== '/api/stats');
    assert.deepEqual(moved, [], 'requests after 300 packets: ' + moved.join(', '));
    assert.equal(await page.locator('.wire-pulse').getAttribute('aria-live'), null, 'the ticking line is not read aloud');

    // LIFTED: always big, a link to the opening on Propagation.
    const row = page.locator('.wire-row', { hasText: 'Lifted conditions' });
    assert.equal(await row.locator('.wire-message').textContent(), 'Lifted conditions: 9 unusually long links');
    assert.equal(await row.locator('.wire-kind').textContent(), 'Lifted · Big');
    assert.equal(await row.evaluate(el => el.classList.contains('wire-big')), true);
    assert.equal(await row.locator('a').getAttribute('href'), '#/analytics?tab=propagation&pwin=7d&popen=' + liftedSince.slice(0, 13));
    assert.equal(state.wire[0].get('kinds'), 'new,back,role,lifted');
    if (mobile) await page.locator('.wire-filters-toggle').tap(); // the filters panel
    const kind = page.getByRole('checkbox', { name: 'Lifted' });
    assert.equal(await kind.isChecked(), true);
    await page.getByText('Lifted', { exact: true }).tap();
    await page.waitForFunction(() => location.hash.includes('kinds=new%2Cback%2Crole') || location.hash.includes('kinds=new,back,role'));
    assert.equal(state.wire.at(-1).get('kinds'), 'new,back,role');
    assert.equal(await noSidewaysScroll(page), true);
    const heights = await page.locator('.wire-controls .wire-button, .wire-controls .wire-option').evaluateAll(n => n.filter(e => e.getClientRects().length).map(e => e.getBoundingClientRect().height));
    assert(heights.every(h => h >= 44), String(heights));
    assert.equal(errors.length, 0, errors.join('\n'));
  } finally { await context.close(); }
}

async function wall(browser, mobile) {
  const { context, page, errors, state } = await open(browser, mobile, { on: true, events: [story] });
  try {
    await page.goto(BASE + '/#/wire?window=7d', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-list')?.textContent.includes('Hill heard'));
    const lineFont = () => page.locator('.wire-line').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    const normal = await lineFont();
    const requests = state.wire.length;
    if (mobile) {
      // A wall screen is not a phone: no button (it would cost the feed a
      // row), but a wall=1 link opens wall display.
      assert.equal(await page.getByRole('button', { name: 'Wall display' }).isVisible(), false);
      await page.evaluate(() => { location.hash = '#/wire?window=7d&wall=1'; });
    } else {
      await page.getByRole('button', { name: 'Wall display' }).tap();
    }
    await page.waitForFunction(() => location.hash === '#/wire?window=7d&wall=1');
    const exit = page.getByRole('button', { name: 'Exit wall display' });
    await exit.waitFor();
    const box = await page.locator('.wire-page').boundingBox();
    const view = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    assert(box.x <= 0 && box.y <= 0 && box.width >= view.w - 1 && box.height >= view.h - 1, JSON.stringify({ box, view }));
    assert.equal(await page.evaluate(() => document.querySelector('.wire-page').contains(document.elementFromPoint(5, 5))), true, 'the navigation shows through');
    // The size can transition (one frame with reduced motion): wait for it.
    await page.waitForFunction(n => parseFloat(getComputedStyle(document.querySelector('.wire-line')).fontSize) >= n * 1.2, normal, { timeout: 3000 })
      .catch(async () => assert.fail('wall text is not larger: ' + normal + ' -> ' + await lineFont()));
    const eb = await exit.boundingBox();
    assert(eb.height >= 44 && eb.y >= 0 && eb.x + eb.width <= view.w && eb.y + eb.height <= view.h, JSON.stringify(eb));
    if (!mobile) assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Exit wall display');
    await page.waitForFunction(() => window.__wake.requested === 1 && window.__wake.type === 'screen');
    assert.equal(state.wire.length, requests, 'wall display asked for the news again');
    // Scrolling the feed keeps the exit in view.
    await page.locator('.wire-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.equal(await exit.isVisible(), true);
    await exit.tap();
    await page.waitForFunction(() => location.hash === '#/wire?window=7d');
    await page.waitForFunction(() => !document.querySelector('.wire-page').classList.contains('wire-wall') && !document.fullscreenElement);
    await page.waitForFunction(() => window.__wake.released === 1);
    if (!mobile) assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Wall display');

    // A direct link opens the CSS layout (no tap, so no browser full screen); Esc leaves it.
    await page.goto(BASE + '/#/wire?wall=1', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await exit.waitFor();
    assert.equal(await page.locator('.wire-page').evaluate(el => el.classList.contains('wire-wall')), true);
    await page.waitForFunction(() => window.__wake.requested >= 1);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !location.hash.includes('wall=1'));
    assert.equal(await page.locator('.wire-wall').count(), 0);

    // Leaving the page from wall display (system Back, a link, a hash
    // change) releases the screen lock: destroy lets go of it (F5).
    await page.evaluate(() => { location.hash = '#/wire?wall=1'; });
    await exit.waitFor();
    await page.waitForFunction(() => window.__wake.requested > window.__wake.released);
    await page.evaluate(() => { location.hash = '#/home'; });
    await page.waitForFunction(() => !document.querySelector('.wire-page'));
    await page.waitForFunction(() => window.__wake.requested === window.__wake.released, null, { timeout: 3000 })
      .catch(async () => assert.fail('the lock is held after leaving: ' + JSON.stringify(await page.evaluate(() => window.__wake))));

    // Leaving the browser's full screen from outside the page (Esc, the
    // browser's own control) leaves wall display too. Headless Chromium
    // has no real full screen: stand in for it.
    await page.evaluate(() => { location.hash = '#/wire?wall=1'; });
    await exit.waitFor();
    await page.evaluate(() => {
      const el = document.querySelector('.wire-page');
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => window.__full || null });
      window.__full = el;
      document.dispatchEvent(new Event('fullscreenchange'));
      window.__full = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    await page.waitForFunction(() => !location.hash.includes('wall=1'), null, { timeout: 3000 })
      .catch(() => assert.fail('leaving full screen kept wall display'));
    assert.equal(await page.locator('.wire-wall').count(), 0);
    assert.equal(errors.length, 0, errors.join('\n'));
  } finally { await context.close(); }
}

async function wallWhenOff(browser) {
  const { context, page } = await open(browser, true, { on: false });
  try {
    await page.goto(BASE + '/#/wire?wall=1', { waitUntil: 'domcontentloaded' });
    await page.getByText('The operator has not turned on MeshView Wire.').waitFor();
    assert.equal(await page.locator('.wire-wall').count(), 0);
    assert.equal(await page.locator('.wire-pulse').isVisible(), false);
    assert.equal(await page.evaluate(() => window.__wake.requested - window.__wake.released <= 0), true);
  } finally { await context.close(); }
}

async function liveButton(browser, mobile, on) {
  const { context, page, errors } = await open(browser, mobile, { on });
  try {
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await page.locator('#liveTvModeBtn').waitFor({ state: 'attached' });
    await page.waitForFunction(() => window.MC_WIRE_ENABLED !== undefined);
    const link = page.locator('#liveWireLink');
    if (!on) {
      await page.waitForTimeout(200);
      assert.equal(await link.isVisible(), false, 'Wire button with the Wire off');
      return;
    }
    await page.waitForFunction(() => !document.getElementById('liveWireLink').hidden);
    assert.equal(await link.getAttribute('href'), '#/wire');
    // The controls (TV mode and Wire) sit behind the gear on every size.
    if (!(await link.isVisible())) await page.locator('#liveControlsToggle').tap();
    await link.waitFor({ state: 'visible' });
    const b = await link.boundingBox();
    assert(b.height >= 44 && b.width >= 44, JSON.stringify(b));
    assert.equal(await noSidewaysScroll(page), true);
    await link.tap();
    await page.waitForFunction(() => location.hash.startsWith('#/wire'));
    await page.locator('.wire-page').waitFor();
    assert.equal(errors.length, 0, errors.join('\n'));
  } finally { await context.close(); }
}

async function areaLink(browser, mobile, on) {
  // dagi: a Wire answer without it would drop the kommune from the address.
  const { context, page } = await open(browser, mobile, { on, dagi: true });
  try {
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0851', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.analytics-dagi-digest-link', { timeout: 20000 });
    const link = page.locator('.analytics-dagi-wire-link');
    if (!on) { assert.equal(await link.count(), 0, 'News link with the Wire off'); return; }
    assert.equal(await link.textContent(), 'News from Aalborg →');
    assert.equal(await link.getAttribute('href'), '#/wire?kommune=0851');
    const lb = await link.boundingBox();
    assert(lb.height >= 44);
    // On its own line it starts where the digest link starts (N2).
    const db = await page.locator('.analytics-dagi-digest-link').boundingBox();
    if (lb.y >= db.y + db.height - 1) assert(Math.abs(lb.x - db.x) <= 1, 'the wrapped link is indented: ' + JSON.stringify({ lb, db }));
    else assert(lb.x > db.x + db.width + 8, 'no space before the link: ' + JSON.stringify({ lb, db }));
    assert.equal(await noSidewaysScroll(page), true);
    await link.tap();
    await page.waitForFunction(() => location.hash === '#/wire?kommune=0851');
  } finally { await context.close(); }
}

// Phone (up to 640 px): the filters sit behind one "Filters" button that
// counts the filters off their default; Pause stays beside it; the feed
// keeps at least 300 px. The desktop row is unchanged. Open or closed is
// not in the address.
const many = Array.from({ length: 40 }, (_, i) => ({ id: 'm' + i, kind: 'new', at, big: false, publicKey: key, name: 'Node ' + i }));

async function filters(browser, mobile, scheme, dagi) {
  const { context, page, errors, state } = await open(browser, mobile, { on: true, events: many, scheme, dagi });
  try {
    await page.goto(BASE + '/#/wire?window=7d&kinds=new,back', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-list')?.textContent.includes('Node 39'));
    if (dagi) {
      // The server's real DAGI directory (its credit, all kommuner): the
      // credit is shown (the licence asks for it), the list is loaded.
      await page.waitForFunction(() => document.querySelector('.wire-credit')?.textContent.length > 20);
      await page.waitForFunction(() => document.querySelectorAll('.wire-controls select option').length > 50);
    }
    const toggle = page.locator('.wire-filters-toggle');
    const windowSelect = page.getByLabel('Window');
    if (!mobile) {
      assert.equal(await toggle.isVisible(), false, 'Filters button on the desktop');
      // The desktop row as before: Window, kinds, Big news only, Pause, Announce.
      const boxes = await page.evaluate(() => ['Window', 'Big news only', 'Pause', 'Announce new lines'].map(name => {
        const el = [...document.querySelectorAll('.wire-controls label, .wire-controls button')].find(e => e.textContent.trim().includes(name));
        const r = el.getBoundingClientRect();
        return [Math.round(r.top), Math.round(r.left)];
      }));
      for (let i = 1; i < boxes.length; i++) {
        assert(boxes[i][0] > boxes[i - 1][0] + 2 || (Math.abs(boxes[i][0] - boxes[i - 1][0]) <= 2 && boxes[i][1] > boxes[i - 1][1]), 'desktop order changed: ' + JSON.stringify(boxes));
      }
      // At 1280 px every control is on one row, as in part A (N1).
      const tops = await page.locator('.wire-controls .wire-button, .wire-controls .wire-option').evaluateAll(n =>
        n.filter(e => e.getClientRects().length).map(e => [e.textContent.trim(), Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().left)]));
      // Part C's "Tone for new lines" comes last; it is the only control
      // that may wrap (with DAGI on, all kommuner), to the next row.
      const tone = tops.find(([name]) => name === 'Tone for new lines');
      const first = tops.filter(([name]) => name !== 'Tone for new lines');
      assert(first.every(([, top]) => Math.abs(top - first[0][1]) <= 2), 'the controls take more than one row at 1280 px: ' + JSON.stringify(tops));
      assert(tone && (tone[1] > first[0][1] + 2 || first.every(([, , left]) => left < tone[2])), 'the tone is not the last control: ' + JSON.stringify(tops));
      if (!dagi) assert(Math.abs(tone[1] - first[0][1]) <= 2, 'with DAGI off the tone wraps: ' + JSON.stringify(tops));
      if (dagi) assert.equal(await page.locator('.wire-credit').isVisible(), true);
      assert.equal(await windowSelect.isVisible(), true);
      assert.equal(errors.length, 0, errors.join('\n'));
      return;
    }
    // Closed on arrival, the count says the list is cut.
    assert.equal(await toggle.textContent(), 'Filters · 2');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await windowSelect.isVisible(), false);
    const tb = await toggle.boundingBox();
    const pb = await page.getByRole('button', { name: 'Pause' }).boundingBox();
    assert(tb.height >= 44 && pb.height >= 44 && Math.abs(tb.y - pb.y) <= 2, 'Filters and Pause on one row: ' + JSON.stringify({ tb, pb }));
    const feed = await settledFeedHeight(page);
    assert(feed >= 300, 'the feed has only ' + feed + ' px at 375x560' + (dagi ? ' with DAGI on' : ''));
    if (dagi) {
      // The credit is at the end of the feed: scrolled to the end, it is in view.
      await page.locator('.wire-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
      const cb = await page.locator('.wire-credit').boundingBox();
      const sb = await page.locator('.wire-scroll').boundingBox();
      assert(cb && cb.height > 0 && cb.y >= sb.y - 1 && cb.y + cb.height <= sb.y + sb.height + 1, 'credit not at the end of the feed: ' + JSON.stringify({ cb, sb }));
    }
    assert.equal(await noSidewaysScroll(page), true);

    await toggle.tap();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await windowSelect.waitFor({ state: 'visible' });
    assert.equal(await page.getByText('Announce new lines').isVisible(), true);
    const heights = await page.locator('.wire-controls .wire-button, .wire-controls .wire-option').evaluateAll(n => n.filter(e => e.getClientRects().length).map(e => e.getBoundingClientRect().height));
    assert(heights.every(h => h >= 44), String(heights));
    await page.getByText('Big news only', { exact: true }).tap();
    await page.waitForFunction(() => location.hash.includes('big=1'));
    await page.waitForFunction(() => document.querySelector('.wire-filters-toggle').textContent === 'Filters · 3');
    assert.equal(state.wire.at(-1).get('big'), '1');
    assert.equal(await page.evaluate(() => /open|filters/i.test(location.hash)), false, 'open state in the address');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'a filter change closed the panel');
    assert.equal(await noSidewaysScroll(page), true);

    // Escape closes and gives focus back to the button.
    await page.keyboard.press('Escape');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await windowSelect.isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.wire-filters-toggle')), true);

    // A fresh arrival with the same address: filters kept, panel closed.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-filters-toggle')?.textContent === 'Filters · 3');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    // Defaults: no count.
    await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-filters-toggle')?.textContent === 'Filters');
    assert.equal(errors.length, 0, errors.join('\n'));
  } finally { await context.close(); }
}

// F1: while the server's history walk runs (liftedPending) the LIFTED
// line stays; when the walk ends it is not counted or announced as new.
// A line that is older than the newest line shown (an opening that takes
// another's place) is not new either; a real new line still is, and so is
// a LIFTED line of the running hour (#1863).
async function liftedThroughTheWalk(browser, mobile) {
  const min = m => new Date(Date.now() - m * 60000).toISOString();
  const lines = Array.from({ length: 40 }, (_, i) => ({ id: 'w' + i, kind: 'new', at: min(100 - i), big: false, publicKey: key, name: 'Node ' + i }));
  const lift = { id: 'lift-w', kind: 'lifted', at: min(130), big: true, links: 7, since: min(250) };
  let answer = { events: [lift, ...lines] };
  // Every answer relabels Node 0 with its number (#1863). A changed label is
  // not a new line, but it is drawn at once, also while new lines are held:
  // the drawn label is the sign that the page has used the answer.
  let served = 0;
  const label = n => '[answer ' + n + ']';
  const stamp = a => (a.events ? { ...a, events: a.events.map(e => (e.id === 'w0' ? { ...e, name: 'Node 0 ' + label(served) } : e)) } : a);
  const { context, page, errors, state } = await open(browser, mobile, { on: true, answer: () => { served++; return stamp(answer); } });
  try {
    // The fake clock jumps a minute per poll, which would trip the socket
    // watchdog; a reconnect skips announcements by design. A socket that
    // never opens keeps this test about the polls.
    await page.addInitScript(() => { window.WebSocket = function () { this.close = () => {}; }; });
    await page.clock.install();
    await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-list')?.textContent.includes('Node 39'));
    const liftedRow = page.locator('.wire-row', { hasText: 'Lifted conditions: 7' });
    assert.equal(await liftedRow.count(), 1);
    const poll = async () => {
      const n = state.wire.length;
      await page.clock.runFor(61000);
      for (let i = 0; i < 50 && state.wire.length <= n; i++) await page.waitForTimeout(100);
      assert(state.wire.length > n, 'no poll');
      // The answer is drawn: its label, or for a failed poll an empty list
      // with the error line.
      if (answer.status) {
        await page.waitForFunction(() => !document.querySelector('.wire-row') && /Could not load MeshView Wire|No contact since/.test(document.querySelector('.wire-page').textContent));
      } else {
        await page.waitForFunction(t => Array.from(document.querySelectorAll('.wire-row')).some(r => r.textContent.includes(t)), label(served));
      }
    };
    // Read at once: a locator waits 30 s for a button that has no text yet.
    const arrivals = () => page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('.wire-actions .wire-button')).find(el => /new line/.test(el.textContent));
      return b && !b.hidden ? b.textContent : '';
    });
    // Scrolled up: a new line waits behind the button instead of moving the feed.
    await page.locator('.wire-scroll').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });

    answer = { events: lines, liftedPending: true }; // the walk runs
    await poll();
    assert.equal(await liftedRow.count(), 1, 'the LIFTED line vanished while the walk ran');
    answer = { events: [lift, ...lines] }; // the walk ended
    await poll();
    assert.equal(await liftedRow.count(), 1);
    assert.equal(await arrivals(), '', 'the returning LIFTED line counted as new');

    // R2: a restart answers with an error before its walk: the LIFTED line
    // is back with the first answer, and is not new when the walk ends.
    answer = { status: 502 };
    await poll();
    assert.equal(await page.locator('.wire-row').count(), 0);
    await poll(); // a second failure must not forget it
    answer = { events: lines, liftedPending: true };
    await poll();
    assert.equal(await liftedRow.count(), 1, 'a failed poll lost the LIFTED line');
    answer = { events: [lift, ...lines] };
    await poll();
    assert.equal(await liftedRow.count(), 1);
    assert.equal(await arrivals(), '', 'the LIFTED line counted as new after a failed poll');
    await page.locator('.wire-scroll').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });

    // An opening that takes another's place, older than the newest line.
    const replace = { ...lift, id: 'lift-x', links: 8, at: min(120) };
    answer = { events: [replace, ...lines] };
    await poll();
    assert.equal(await arrivals(), '', 'an old line counted as new');
    assert.equal(await page.locator('.wire-row', { hasText: 'Lifted conditions: 8' }).count(), 1);
    // A real new line is still counted.
    answer = { events: [replace, ...lines, { ...story, id: 'n-new', at: min(1), name: 'Fresh' }] };
    await poll();
    assert.equal(await arrivals(), '1 new line');

    // At the end of the feed: an old line is not announced, a new one is.
    await page.locator('.wire-actions .wire-button', { hasText: /new line/ }).click();
    await page.locator('.wire-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    if (mobile) await page.locator('.wire-filters-toggle').tap();
    await page.getByText('Announce new lines').click();
    if (mobile) await page.keyboard.press('Escape');
    const announced = () => page.locator('.wire-page .sr-only[aria-live]').textContent();
    answer = { events: [replace, ...lines, { ...story, id: 'n-new', at: min(1), name: 'Fresh' }, { ...lift, id: 'lift-y', links: 6, at: min(110) }] };
    await poll();
    assert.equal(await page.locator('.wire-row', { hasText: 'Lifted conditions: 6' }).count(), 1);
    assert.equal(await announced(), '', 'an old line was announced');
    answer = { events: [...answer.events, { ...story, id: 'n-new2', at: new Date(Date.now()).toISOString(), name: 'Newest' }] };
    await poll();
    assert.match(await announced(), /Newest heard for the first time/);
    // R1: a role change is reported half an hour after its time. It is new,
    // although a newer line is already shown.
    answer = { events: [...answer.events, { id: 'role-late', kind: 'role', at: min(40), big: true, publicKey: key, name: 'Town', role: 'room' }] };
    await poll();
    assert.match(await announced(), /Town is now a room server/);
    // #1863: an opening is news at the end of its second lifted hour, the
    // running hour's start, while a line from later in that hour (Newest)
    // is already shown. It is announced as new. asOf is the server's time
    // of the answer and sets the running hour.
    const hourStart = Math.floor(Date.now() / 3600000) * 3600000 - 3600000;
    answer = { events: [...answer.events, { ...lift, id: 'lift-now', links: 5, at: new Date(hourStart).toISOString() }], asOf: new Date(hourStart + 20 * 60000).toISOString() };
    await poll();
    assert.match(await announced(), /Lifted conditions: 5 unusually long links/, 'a LIFTED line of the running hour was not new');
    assert.equal(errors.length, 0, errors.join('\n'));
  } finally { await context.close(); }
}

// R4: only LIFTED chosen and the page opened while the walk runs: the line
// that comes when the walk ends is hours old, not news. The next opening is.
async function liftedOnlyOpenedInTheWalk(browser) {
  let answer = { events: [], liftedPending: true };
  const { context, page, errors, state } = await open(browser, false, { on: true, answer: () => answer });
  try {
    await page.addInitScript(() => { window.WebSocket = function () { this.close = () => {}; }; });
    await page.clock.install();
    await page.goto(BASE + '/#/wire?kinds=lifted', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /Nothing new/.test(document.querySelector('.wire-page')?.textContent || ''));
    await page.getByText('Announce new lines').click();
    const announced = () => page.locator('.wire-page .sr-only[aria-live]').textContent();
    const poll = async text => {
      await page.clock.runFor(61000);
      await page.waitForFunction(t => document.querySelector('.wire-list').textContent.includes(t), text);
    };
    answer = { events: [lifted] };
    await poll('9 unusually long links');
    assert.equal(await announced(), '', 'an hours-old LIFTED line was announced');
    answer = { events: [lifted, { ...lifted, id: 'lift-2', links: 12, at: new Date().toISOString() }] };
    await poll('12 unusually long links');
    assert.match(await announced(), /12 unusually long links/);
    assert(state.wire.length >= 3);
    assert.equal(errors.length, 0, errors.join('\n'));
  } finally { await context.close(); }
}

// Turning a phone (375 to 700 px wide) moves the DAGI credit out of the
// feed, and back.
async function creditFollowsTheWidth(browser) {
  const { context, page } = await open(browser, true, { on: true, events: many, dagi: true });
  try {
    await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
    const inFeed = want => page.waitForFunction(w => {
      const credit = document.querySelector('.wire-credit');
      return !!credit && !!credit.closest('.wire-scroll') === w;
    }, want, { timeout: 5000 });
    await inFeed(true);
    await page.setViewportSize({ width: 700, height: 375 });
    await inFeed(false);
    await page.setViewportSize({ width: 375, height: 700 });
    await inFeed(true);
  } finally { await context.close(); }
}

// The router focuses the heading for screen readers; a heading is not a
// control, so it gets no visible frame. Real controls keep their ring.
async function headingFocus(browser, mobile, scheme) {
  const { context, page } = await open(browser, mobile, { on: true, events: [story], scheme });
  try {
    await page.goto(BASE + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-list')?.textContent.includes('Hill heard'));
    await page.waitForFunction(() => document.activeElement && document.activeElement.matches('.wire-head h2'));
    const ring = sel => page.evaluate(s => { const cs = getComputedStyle(document.querySelector(s)); return cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth); }, sel);
    assert.equal(await ring('.wire-head h2'), 0, 'focus frame on the heading');
    await page.keyboard.press('Tab');
    const control = await page.evaluate(() => { const el = document.activeElement; el.setAttribute('data-ring-probe', ''); return el.tagName + (el.className ? '.' + el.className : ''); });
    // The outline can transition (one frame with reduced motion): wait for it.
    await page.waitForFunction(() => { const cs = getComputedStyle(document.querySelector('[data-ring-probe]')); return cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2; }, null, { timeout: 3000 })
      .catch(() => assert.fail('no focus ring on the next control: ' + control));
    // The heading's own frame stays off after the same wait.
    await page.locator('.wire-head h2').evaluate(el => el.focus());
    await page.waitForTimeout(100);
    assert.equal(await ring('.wire-head h2'), 0, 'focus frame on the heading after a wait');
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const mobile of [true, false]) {
      await liftedThroughTheWalk(browser, mobile);
      await statusAndLifted(browser, mobile);
      await wall(browser, mobile);
      await liveButton(browser, mobile, true);
      await areaLink(browser, mobile, true);
    }
    for (const scheme of ['light', 'dark']) {
      for (const mobile of [true, false]) {
        await filters(browser, mobile, scheme, false);
        await filters(browser, mobile, scheme, true);
        await headingFocus(browser, mobile, scheme);
      }
    }
    await liftedOnlyOpenedInTheWalk(browser);
    await creditFollowsTheWidth(browser);
    await wallWhenOff(browser);
    await liveButton(browser, true, false);
    await areaLink(browser, false, false);
    console.log('MeshView Wire terminal tests passed (375×560 touch, 1280×800)');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
