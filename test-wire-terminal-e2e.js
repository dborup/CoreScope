#!/usr/bin/env node
'use strict';

// #1806 part B: the terminal feeling of MeshView Wire. The status line
// (packets last hour, observers, last packet) moves with no request per
// packet; wall display (CSS layout plus the Fullscreen API, larger text,
// an exit in view, a screen wake lock); LIFTED lines; the Wire button on
// Live and "News from <kommune>" on the area page, only with the Wire on.
// /api/wire and /api/stats are stubbed in the server's shapes; the client
// config is the real one with wireEnabled set by the test.

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');
installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const at = new Date(Date.now() - 3600 * 1000).toISOString();
const key = 'e'.repeat(64);
const lifted = { id: 'lift-1', kind: 'lifted', at, big: true, links: 9, since: '2026-01-02T01:00:00Z' };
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
    return route.fulfill({ json: { enabled: opts.on, dagi: false, window: '24h', asOf: new Date().toISOString(), truncated: false, events: opts.events || [] } });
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
    const first = mobile ? '1,412/h · 37 obs · ' : '1,412 packets last hour · 37 observers · ';
    await page.waitForFunction(([sel, text]) => document.querySelector(sel)?.textContent.startsWith(text), [shown, first]);
    assert.equal(await pulse.isVisible(), true);
    assert.equal(await page.locator(mobile ? '.wire-pulse-long' : '.wire-pulse-short').isVisible(), false);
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
    assert.equal(await row.locator('a').getAttribute('href'), '#/analytics?tab=propagation&pwin=7d&popen=2026-01-02T01');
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
  const { context, page } = await open(browser, mobile, { on });
  try {
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0851', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.analytics-dagi-digest-link', { timeout: 20000 });
    const link = page.locator('.analytics-dagi-wire-link');
    if (!on) { assert.equal(await link.count(), 0, 'News link with the Wire off'); return; }
    assert.equal(await link.textContent(), 'News from Aalborg →');
    assert.equal(await link.getAttribute('href'), '#/wire?kommune=0851');
    assert((await link.boundingBox()).height >= 44);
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

async function filters(browser, mobile, scheme) {
  const { context, page, errors, state } = await open(browser, mobile, { on: true, events: many, scheme });
  try {
    await page.goto(BASE + '/#/wire?window=7d&kinds=new,back', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.wire-list')?.textContent.includes('Node 39'));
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
    const feed = await page.locator('.wire-scroll').evaluate(el => el.clientHeight);
    assert(feed >= 300, 'the feed has only ' + feed + ' px at 375x560');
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
      await statusAndLifted(browser, mobile);
      await wall(browser, mobile);
      await liveButton(browser, mobile, true);
      await areaLink(browser, mobile, true);
    }
    for (const scheme of ['light', 'dark']) {
      for (const mobile of [true, false]) {
        await filters(browser, mobile, scheme);
        await headingFocus(browser, mobile, scheme);
      }
    }
    await wallWhenOff(browser);
    await liveButton(browser, true, false);
    await areaLink(browser, false, false);
    console.log('MeshView Wire terminal tests passed (375×560 touch, 1280×800)');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
