#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');
const { settled, settledFeedHeight, recordFeedFrames, feedFrames } = require('./tests/e2e-wire-feed');
installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOCAL = 'http://127.0.0.1:13806';
const ROOT = path.join(__dirname, 'public');
const at = new Date(Date.UTC(2026, 0, 2, 3)).toISOString();
const key = 'f'.repeat(64);
const hostile = '<img src=x onerror=alert(1)>\u202e';
const story = (id, name, extra = {}) => ({ id, kind: 'new', at, publicKey: key, name, ...extra });
const dagi = { enabled: true, credit: 'Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet', layers: [{ layer: 'kommune', param: 'kommune', areas: [{ code: '0851', name: 'Aalborg' }, { code: '0751', name: 'Aarhus' }] }] };

async function setup(page, state) {
  const base = process.env.WIRE_STATIC_FIXTURE === '1' ? LOCAL : BASE;
  if (base === LOCAL) {
    await page.route(LOCAL + '/**', route => {
      const request = new URL(route.request().url());
      const file = path.join(ROOT, request.pathname === '/' ? 'index.html' : request.pathname);
      const type = { '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html' }[path.extname(file)];
      if (request.pathname === '/api/stats') return route.fulfill({ json: { totalPackets: 42000, totalNodes: 2000, totalObservers: 130 } });
      if (request.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
      if (!fs.existsSync(file)) return route.fulfill({ status: 204 });
      if (request.pathname === '/') {
        const body = fs.readFileSync(file, 'utf8').replace(/__OG_IMAGE_DIMS__|__OG_PAGE_META__/g, '');
        return route.fulfill({ contentType: type, body });
      }
      return route.fulfill({ path: file, contentType: type });
    });
  }
  await page.route('**/api/config/client', route => route.fulfill({ json: { wireEnabled: state.on, dagi: state.dagi } }));
  await page.route('**/api/config/dagi', async route => {
    if (state.directory) await state.directory;
    return route.fulfill({ json: dagi });
  });
  await page.route('**/api/wire?*', async route => {
    state.queries.push(new URL(route.request().url()).searchParams);
    (state.sent = state.sent || new Set()).add(route.request());
    if (state.hold) await state.hold;
    if (state.badKommune && state.queries.at(-1).has('kommune')) return route.fulfill({ status: 400, json: {} });
    if (state.fail === 'network') return route.abort();
    if (state.fail === 'server') return route.fulfill({ status: 500, json: {} });
    return route.fulfill({ json: { enabled: state.on, dagi: state.dagi, window: '24h', asOf: at, truncated: state.truncated, events: state.events } });
  });
  return base;
}

async function waitText(page, selector, text) {
  await page.waitForFunction(([sel, value]) => document.querySelector(sel)?.textContent.includes(value), [selector, text]);
}

async function refresh(page, state) {
  const requests = state.queries.length;
  // The answer to a request sent from here on: one still on its way (the
  // load after a new window) must not end the wait (#1938).
  const earlier = new Set(state.sent);
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/wire?') && !earlier.has(r.request())),
    page.evaluate(() => dispatchEvent(new Event('corescope:ws-open'))),
  ]);
  assert.equal(state.queries.length, requests + 1);
}

async function mobile(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const state = { on: true, dagi: true, events: [story('1', hostile), story('2', 'Town', { kind: 'role', role: 'room', big: true })], queries: [] };
  const base = await setup(page, state);
  await page.goto(base + '/#/wire?window=7d&kommune=0851&kinds=new,role&big=1', { waitUntil: 'domcontentloaded' });
  await waitText(page, '.wire-list', 'Town is now a room server');
  // Part B: on a phone the filters sit behind the Filters button.
  await page.getByRole('button', { name: /^Filters/ }).tap();
  await page.getByRole('option', { name: 'Aalborg' }).waitFor({ state: 'attached' });
  assert.equal(state.queries[0].get('window'), '7d');
  assert.equal(state.queries[0].get('kommune'), '0851');
  assert.equal(state.queries[0].get('kinds'), 'new,role');
  assert.equal(state.queries[0].get('big'), '1');
  assert.equal(await page.getByLabel('Kommune').inputValue(), '0851');
  assert.equal(await page.getByRole('checkbox', { name: 'Announce new lines' }).isChecked(), false);
  assert.equal(await page.locator('.wire-list img').count(), 0);
  assert.equal(await page.locator('.wire-message').first().textContent(), '<img src=x onerror=alert(1)> heard for the first time');
  assert.equal(await page.locator('.wire-line').first().getAttribute('href'), '#/nodes/' + key);
  assert.equal(await page.locator('#app').evaluate(el => getComputedStyle(el).animationName), 'none');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  const measures = await page.locator('.wire-controls .wire-button, .wire-controls .wire-option, .wire-controls select').evaluateAll(nodes => nodes.filter(n => n.getClientRects().length).map(n => n.getBoundingClientRect().height));
  assert(measures.every(height => height >= 44), String(measures));
  if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, 'wire-mobile.png') });
  await page.getByText('Big news only', { exact: true }).tap();
  await page.waitForFunction(() => !location.hash.includes('big=1'));
  await page.waitForFunction(() => document.querySelectorAll('.wire-line').length === 2);
  assert.equal(state.queries.at(-1).has('big'), false);
  state.badKommune = true;
  await page.getByLabel('Kommune').selectOption('0751');
  await page.waitForFunction(() => !location.hash.includes('kommune='));
  await waitText(page, '.wire-list', 'Town is now a room server');
  assert.equal(state.queries.at(-2).get('kommune'), '0751');
  assert.equal(state.queries.at(-1).has('kommune'), false);
  assert.equal(await page.getByLabel('Kommune').inputValue(), '');
  assert.equal(errors.length, 0, errors.join('\n'));
  await context.close();
}

async function desktop(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const many = Array.from({ length: 60 }, (_, i) => story('row-' + i, 'Node ' + i));
  const state = { on: true, dagi: false, events: many, queries: [] };
  const base = await setup(page, state);
  await page.goto(base + '/#/wire?kommune=0851', { waitUntil: 'domcontentloaded' });
  await waitText(page, '.wire-list', 'Node 59 heard for the first time');
  assert.equal(state.queries[0].has('kommune'), false);
  assert.equal(await page.getByLabel('Kommune').isVisible(), false);
  if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, 'wire-desktop.png') });
  const scroller = page.locator('.wire-scroll');
  await scroller.evaluate(el => { el.scrollTop = 500; window.retainedWireLink = el.querySelectorAll('a')[12]; });
  await page.locator('.wire-line').nth(12).evaluate(el => el.focus({ preventScroll: true }));
  state.events = many.slice(1).concat(story('late1', 'Late one'), story('late2', 'Late two'));
  await refresh(page, state);
  await page.getByRole('button', { name: '2 new lines' }).waitFor();
  assert.equal(await page.locator('.wire-list').innerText().then(s => s.includes('Late one')), false);
  const scroll = await scroller.evaluate(el => el.scrollTop);
  assert(Math.abs(scroll - 455) <= 3, 'expected scroll anchor at ~455, was ' + scroll);
  assert.equal(await page.evaluate(() => document.activeElement === window.retainedWireLink), true);
  assert.equal(await page.locator('.wire-page [aria-live]').textContent(), '');
  await page.getByRole('button', { name: '2 new lines' }).focus();
  await page.keyboard.press('Enter');
  await waitText(page, '.wire-list', 'Late two');
  await page.getByRole('button', { name: 'Pause' }).click();
  state.events = many.slice(2).concat(story('late2', 'Renamed'), story('quiet', 'Stays paused'));
  await refresh(page, state);
  await waitText(page, '.wire-list', 'Renamed');
  assert.doesNotMatch(await page.locator('.wire-list').innerText(), /Node 1 heard|Late one|Stays paused/);
  state.events = [story('filtered', 'Initial filtered line')];
  await page.getByLabel('Window').selectOption('7d');
  await waitText(page, '.wire-list', 'Initial filtered line');
  state.events.push(story('paused-next', 'Still waiting'));
  await refresh(page, state);
  assert.doesNotMatch(await page.locator('.wire-list').innerText(), /Still waiting/);
  await page.getByRole('button', { name: 'Resume' }).click();
  await waitText(page, '.wire-list', 'Still waiting');
  await page.getByLabel('Window').selectOption('24h');
  await waitText(page, '.wire-list', 'Still waiting');

  state.fail = 'network';
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await waitText(page, '.wire-status', 'No contact since');
  assert.equal(await page.locator('.wire-line').count(), 0);
  state.fail = 'server';
  await page.getByRole('button', { name: 'Try again' }).click();
  await waitText(page, '.wire-status', 'Could not load');
  state.fail = null;
  state.events = [];
  await page.getByRole('button', { name: 'Try again' }).click();
  await waitText(page, '.wire-status', 'Nothing new in this window');
  assert.equal(await page.getByRole('link', { name: 'View 7 days' }).getAttribute('href'), '#/wire?window=7d');
  // The window's own load is over before refresh() counts requests.
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/wire?') && r.url().includes('window=7d')),
    page.getByRole('link', { name: 'View 7 days' }).click(),
  ]);
  await page.waitForFunction(() => document.querySelector('.wire-page select').value === '7d');

  state.truncated = true;
  state.events = [story('last', 'Latest')];
  await refresh(page, state);
  await page.locator('.wire-truncated').waitFor({ state: 'visible' });
  await page.goto(base + '/#/tools', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-wire-card]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-wire-card]').getAttribute('href'), '#/wire');
  assert.equal(errors.length, 0, errors.join('\n'));
  await context.close();
}

async function recovery(browser, mobile, colorScheme, reading = 'follow') {
  const viewport = mobile ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: true, colorScheme, reducedMotion: 'reduce',
    locale: 'en-GB', timezoneId: 'Europe/Copenhagen',
  });
  const page = await context.newPage();
  const events = Array.from({ length: 60 }, (_, i) => story('row-' + i, 'Node ' + i,
    { at: i < 59 ? '2026-01-01T22:59:00Z' : '2026-01-01T23:01:00Z' }));
  let releaseDirectory;
  const directory = new Promise(resolve => { releaseDirectory = resolve; });
  const state = { on: true, dagi: true, events, directory, queries: [] };
  const base = await setup(page, state);
  await page.addInitScript(recordFeedFrames);
  await page.goto(base + '/#/wire' + (mobile ? '?window=7d' : ''), { waitUntil: 'domcontentloaded' });
  await waitText(page, '.wire-list', 'Node 59 heard');
  // #1939: the feed has its height in the first frame that draws lines.
  const coldFrames = await feedFrames(page);
  assert.deepEqual(coldFrames, coldFrames.map(() => coldFrames.at(-1)), 'the feed jumped when the lines came: ' + coldFrames.join(', ') + ' px');
  const scroller = page.locator('.wire-scroll');
  const list = page.locator('.wire-list');
  const lines = page.locator('.wire-line');
  const time = page.locator('.wire-line time');
  const gap = () => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  const position = () => scroller.evaluate(el => el.scrollTop);
  const initialGap = await gap();
  assert(Math.abs(initialGap) <= 8, 'cold start left a gap of ' + initialGap + ' px');
  assert.equal(await page.locator('.wire-credit').textContent(), '');
  if (reading === 'paused') await page.getByRole('button', { name: 'Pause' }).tap();
  if (reading === 'scrolled') await scroller.evaluate(el => { el.scrollTop = 500; });
  const beforeCredit = await position();
  releaseDirectory();
  await waitText(page, '.wire-credit', dagi.credit);
  assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
  if (reading !== 'follow') {
    assert.equal(await position(), beforeCredit, reading + ' reader moved on directory load');
    state.events = events.concat(story('late', 'Deferred arrival'));
    await refresh(page, state);
    await page.waitForFunction(() => document.querySelector('.wire-actions').textContent.includes('1 new line'));
    assert.equal(await lines.count(), 60);
    assert.equal(await position(), beforeCredit, reading + ' reader moved on refresh');
    await page.getByRole('button', { name: reading === 'paused' ? 'Resume' : '1 new line' }).tap();
    await waitText(page, '.wire-list', 'Deferred arrival');
    await context.close();
    return;
  }
  const afterCredit = await gap();
  assert(Math.abs(afterCredit) <= 1, 'directory left a gap of ' + afterCredit + ' px');
  assert.match(await time.nth(58).innerText(), /1 Jan.*23:59/);
  assert.match(await time.nth(59).innerText(), /2 Jan.*00:01/);
  if (mobile) assert(await settledFeedHeight(page) >= 225, 'leave space for news');
  if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({
    path: path.join(process.env.WIRE_SCREENSHOT_DIR, 'wire-' + viewport.width + '-' + colorScheme + '.png'),
  });

  const filters = page.getByRole('button', { name: /^Filters/ });
  if (mobile) await filters.tap(); // part B: the phone's filters panel
  await page.getByLabel('Announce new lines').tap();
  if (mobile) await filters.tap();
  state.events = events.concat(story('backlog', 'Reconnect backlog'));
  await refresh(page, state);
  await waitText(page, '.wire-list', 'Reconnect backlog');
  assert.equal(await lines.count(), 61);
  assert(Math.abs(await gap()) <= 1, 'automatically follow the next new line');
  assert.equal(await page.locator('.wire-page [aria-live]').textContent(), '');
  await page.getByRole('button', { name: 'Pause' }).tap();
  await context.setOffline(true);
  await waitText(page, '.wire-status', 'No contact since');
  assert.equal(await lines.count(), 0);
  // A second failure while offline must not overwrite the original position.
  await page.getByRole('button', { name: 'Try again' }).tap();
  let release;
  state.hold = new Promise(resolve => { release = resolve; });
  const retry = page.waitForRequest(r => r.url().includes('/api/wire?'));
  await context.setOffline(false);
  await retry;
  assert.equal(await lines.count(), 0);
  state.events = events.slice(1, -1).concat(story('row-59', 'Updated'), story('fresh', 'Arrival'));
  release();
  state.hold = null;
  await page.waitForFunction(() => document.querySelector('.wire-status').textContent === '');
  assert.equal(await lines.count(), 59);
  assert.match(await list.innerText(), /Updated/);
  assert.doesNotMatch(await list.textContent(), /Node 0 heard|Node 59 heard|Arrival/);
  await page.getByRole('button', { name: 'Resume' }).tap();
  await waitText(page, '.wire-list', 'Arrival');
  assert.match(await page.locator('.wire-page [aria-live]').textContent(), /Arrival/);

  // Losing a row above the viewport must not shift the line being read.
  const offset = () => lines.getByText('Node 12 heard', { exact: false }).evaluate(el =>
    el.getBoundingClientRect().top - el.closest('.wire-scroll').getBoundingClientRect().top);
  await scroller.evaluate(el => { el.scrollTop = el.querySelectorAll('li')[11].offsetTop - el.querySelector('li').offsetTop + 4; });
  const before = await offset();
  state.fail = 'server';
  await refresh(page, state);
  await waitText(page, '.wire-status', 'Could not load');
  assert.equal(await lines.count(), 0);
  state.fail = null;
  state.events = state.events.slice(1).concat(story('late', 'Waiting'));
  await page.getByRole('button', { name: 'Try again' }).tap();
  await page.waitForFunction(() => document.querySelector('.wire-status').textContent === '');
  const restoredFrames = await feedFrames(page);
  assert.deepEqual(restoredFrames, restoredFrames.map(() => restoredFrames.at(-1)), 'the feed jumped when the lines came back: ' + restoredFrames.join(', ') + ' px');
  // #1939: where the line is once the layout has settled, not in the frame
  // that brought it back.
  const restored = await settled(offset, 'the reading position');
  assert(Math.abs(restored - before) <= 1, 'restore reading position: ' + before + ' px before, ' + restored + ' px after');
  assert.doesNotMatch(await list.textContent(), /Node 1 heard|Waiting/);
  await page.getByRole('button', { name: '1 new line' }).tap();
  await waitText(page, '.wire-list', 'Waiting');
  await context.close();
}

async function visibility(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const state = { on: true, dagi: false, events: [story('1', 'Before hide')], queries: [] };
  const base = await setup(page, state);
  await page.goto(base + '/#/wire', { waitUntil: 'domcontentloaded' });
  await waitText(page, '.wire-list', 'Before hide');
  await page.evaluate(() => {
    window.testWireHidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.testWireHidden });
    document.dispatchEvent(new Event('visibilitychange'));
    dispatchEvent(new Event('corescope:ws-open'));
  });
  let release;
  state.hold = new Promise(resolve => { release = resolve; });
  const requests = state.queries.length;
  const resumed = page.waitForRequest(r => r.url().includes('/api/wire?'));
  await page.evaluate(() => {
    window.testWireHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    dispatchEvent(new Event('corescope:ws-open'));
  });
  await resumed;
  assert.equal(await page.locator('.wire-scroll').isVisible(), false);
  state.events = [story('2', 'After revalidation')];
  release();
  state.hold = null;
  await waitText(page, '.wire-list', 'After revalidation');
  assert.equal(state.queries.length, requests + 1);
  assert.equal(await page.locator('.wire-scroll').isVisible(), true);
  assert.doesNotMatch(await page.locator('.wire-list').innerText(), /Before hide/);

  let releaseReconnect;
  let observedReconnect;
  const firstHeld = new Promise(resolve => { observedReconnect = resolve; });
  const holdReconnect = new Promise(resolve => { releaseReconnect = resolve; });
  state.hold = { then(resolve, reject) { observedReconnect(); return holdReconnect.then(resolve, reject); } };
  const firstReconnect = page.waitForRequest(r => r.url().includes('/api/wire?'));
  await page.evaluate(() => dispatchEvent(new Event('corescope:ws-open')));
  await firstReconnect;
  await firstHeld;
  const replacement = page.waitForRequest(r => r.url().includes('/api/wire?'), { timeout: 5000 });
  state.hold = null;
  state.events = [story('3', 'After second reconnect')];
  await page.evaluate(() => dispatchEvent(new Event('corescope:ws-open')));
  releaseReconnect();
  await replacement;
  await waitText(page, '.wire-list', 'After second reconnect');
  assert.equal(state.queries.length, requests + 3);

  let releaseOffline;
  state.hold = new Promise(resolve => { releaseOffline = resolve; });
  const pending = page.waitForRequest(r => r.url().includes('/api/wire?'));
  await page.evaluate(() => dispatchEvent(new Event('corescope:ws-open')));
  await pending;
  const cancelled = page.waitForEvent('requestfailed', { predicate: r => r.url().includes('/api/wire?') });
  await page.evaluate(() => {
    window.testWireOnline = false;
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => window.testWireOnline });
    dispatchEvent(new Event('offline'));
  });
  await waitText(page, '.wire-status', 'No contact since');
  releaseOffline();
  state.hold = null;
  await cancelled;
  assert.equal(await page.locator('.wire-line').count(), 0);

  state.events = [story('5', 'Back online')];
  await page.evaluate(() => {
    window.testWireOnline = true;
    dispatchEvent(new Event('online'));
  });
  await waitText(page, '.wire-list', 'Back online');

  const interrupted = page.waitForRequest(r => r.url().includes('/api/wire?'));
  await page.evaluate(() => dispatchEvent(new Event('corescope:ws-open')));
  await interrupted;
  state.events = [story('6', 'Rapid offline then online')];
  await page.evaluate(() => {
    window.testWireOnline = false;
    dispatchEvent(new Event('offline'));
    window.testWireOnline = true;
    dispatchEvent(new Event('online'));
  });
  await page.waitForFunction(() => document.querySelector('.wire-list').textContent.includes('Rapid offline then online'), null, { timeout: 5000 });

  let releaseOnline;
  let observedOnline;
  const onlineHeld = new Promise(resolve => { observedOnline = resolve; });
  const holdOnline = new Promise(resolve => { releaseOnline = resolve; });
  state.hold = { then(resolve, reject) { observedOnline(); return holdOnline.then(resolve, reject); } };
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await onlineHeld;
  const afterOnline = page.waitForRequest(r => r.url().includes('/api/wire?'), { timeout: 5000 });
  state.hold = null;
  state.events = [story('7', 'Later reconnect during online refresh')];
  await page.evaluate(() => dispatchEvent(new Event('corescope:ws-open')));
  releaseOnline();
  await afterOnline;
  await waitText(page, '.wire-list', 'Later reconnect during online refresh');
  await context.close();
}

async function off(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const state = { on: false, dagi: false, events: [], queries: [] };
  const base = await setup(page, state);
  await page.goto(base + '/#/wire', { waitUntil: 'domcontentloaded' });
  await waitText(page, '.wire-status', 'operator has not turned on');
  assert.equal(state.queries.length, 0);
  await page.goto(base + '/#/tools', { waitUntil: 'domcontentloaded' });
  await page.locator('.tools-landing').waitFor();
  await page.evaluate(() => window.MeshConfigReady);
  assert.equal(await page.locator('[data-wire-card]').count(), 0);
  await context.close();
}

async function replacementWhilePaused(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    const state = { on: true, dagi: false, events: [story('gone', 'Previous line')], queries: [] };
    const base = await setup(page, state);
    await page.goto(base + '/#/wire', { waitUntil: 'domcontentloaded' });
    await waitText(page, '.wire-list', 'Previous line');
    await page.getByRole('button', { name: 'Pause' }).tap();
    await context.setOffline(true);
    await waitText(page, '.wire-status', 'No contact since');
    const lines = page.locator('.wire-row');
    assert.equal(await lines.count(), 0);

    state.events = [story('new', 'New line after outage')];
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/wire?') && r.ok()),
      context.setOffline(false),
    ]);
    await page.waitForFunction(() => !document.querySelector('.wire-status').textContent.includes('No contact since'));
    const resume = page.getByRole('button', { name: 'Resume' });
    const status = page.locator('.wire-status');
    assert.equal(await resume.getAttribute('aria-pressed'), 'true');
    assert.equal(await lines.count(), 0, 'old rows must stay gone and new ones must stay paused');
    assert.equal(await page.getByRole('button', { name: '1 new line' }).count(), 0);
    assert.equal(await status.textContent(), 'New lines are waiting', 'explain the empty list when no paused rows survive');
    assert.equal(await status.isVisible(), true);

    await resume.tap();
    assert.equal(await lines.count(), 1);
    assert.match(await lines.first().textContent(), /New line after outage/);
    assert.equal(await status.textContent(), '');
    assert.equal(await status.isVisible(), false);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const scheme of ['light', 'dark']) {
      await recovery(browser, true, scheme);
      await recovery(browser, false, scheme);
    }
    for (const reading of ['paused', 'scrolled']) {
      await recovery(browser, true, 'light', reading);
      await recovery(browser, false, 'dark', reading);
    }
    await mobile(browser);
    await desktop(browser);
    await visibility(browser);
    await off(browser);
    await replacementWhilePaused(browser);
    console.log('MeshView Wire browser tests passed (375×560 touch, 1280×800 desktop, feature off)');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
