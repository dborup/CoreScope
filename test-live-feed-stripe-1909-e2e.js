#!/usr/bin/env node
/* Issue #1909 — a rebuilt Live feed row keeps its colour stripe.
 *
 * For each colour mode (by hash, by scope, both off) a stubbed WS packet
 * makes a new feed row; its inline border-left is the reference. Then the
 * feed is rebuilt, and the new element drawn for the same packet must have
 * the same stripe (none with both modes off):
 *   - Multibyte only on and off (real click; real taps on a phone),
 *   - a light → dark switch by the header toggle (desktop); the reference
 *     is then a new row for the same hash on a page that starts dark.
 *   - review N1: a GRP_TXT row on a channel with a picked colour gets
 *     that colour's 3px bar on a new row and on a rebuilt one (Multibyte
 *     on/off), with colour by hash and with both modes off.
 * The rebuilt row is a different element than the one tagged before the
 * trigger, so the check cannot read the old row.
 *
 * Runs at 1280x800 and at 375x560 with touch.
 * Usage: BASE_URL=http://localhost:13581 node test-live-feed-stripe-1909-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-live-feed-stripe-1909-e2e.js';
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const A = 'e2e1909' + 'a'.repeat(57);
const B = 'e2e1909' + 'b'.repeat(57);
const VIEW = 'lat=50.5&lon=10.5&zoom=11';
const MODES = [
  { name: 'colour by hash', hash: true, scope: false, striped: true },
  { name: 'colour by scope', hash: false, scope: true, striped: true },
  { name: 'both off', hash: false, scope: false, striped: false },
];

function nodesBody() {
  const now = new Date().toISOString();
  const node = (pk, name, lat, lon) => ({
    public_key: pk, name, role: 'repeater', lat, lon, last_seen: now, last_heard: now, first_seen: now, advert_count: 3,
  });
  const nodes = [node(A, 'E2E-1909 A', 50.5, 10.5), node(B, 'E2E-1909 B', 50.51, 10.52)];
  return JSON.stringify({ nodes, total: nodes.length, counts: {} });
}

// A page on Live with the mode and theme saved before it loads, once the
// boot theme refresh (which also rebuilds the feed) is behind it.
async function openLive(browser, vp, mode, theme, chanColors) {
  const touch = !!vp.touch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route(/\/api\/nodes\?/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: nodesBody() }));
  await page.addInitScript((a) => {
    if (!sessionStorage.getItem('e2e1909')) {
      sessionStorage.setItem('e2e1909', '1');
      localStorage.clear();
      localStorage.setItem('meshcore-theme', a.theme);
      localStorage.setItem('meshcore-color-packets-by-hash', String(a.hash));
      localStorage.setItem('meshcore-color-packets-by-scope', String(a.scope));
      localStorage.setItem('live-multibyte-only', 'false');
      if (a.chanColors) localStorage.setItem('live-channel-colors', JSON.stringify(a.chanColors));
    }
    window.__t1909 = { changedAt: -1, refreshedAt: -1, refreshes: 0 };
    addEventListener('theme-changed', () => { window.__t1909.changedAt = performance.now(); });
    addEventListener('theme-refresh', () => { window.__t1909.refreshedAt = performance.now(); window.__t1909.refreshes++; });
  }, { theme, hash: mode.hash, scope: mode.scope, chanColors: chanColors || null });
  await page.goto(BASE + '/?r=' + Date.now() + '#/live?' + VIEW, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((k) => {
    const m = window._liveNodeMarkers && window._liveNodeMarkers();
    const t = window.__t1909;
    return !!(window._liveWSHandler && window._liveWSHandler()) && m && m[k] &&
      window._customizerV2 && window._customizerV2.initDone && t.refreshedAt > t.changedAt;
  }, A, { timeout: 20000 });
  return { ctx, page, errors, touch };
}

let seq = 0;
function newHash() { return 'e2e1909' + (++seq) + 'x' + Date.now().toString(16); }
// One stubbed WS packet (a named scope, so scope mode colours it), on
// channel chan when given.
async function send(page, hash, chan) {
  await page.evaluate((a) => window._liveWSHandler()({ type: 'packet', data: {
    id: 1909000 + a.seq, hash: a.hash, raw_hex: '1500', route_type: 0, payload_type: 5,
    scope_name: '#dk', path_json: '["E2","E2"]', resolved_path: [a.a, a.b],
    observer_id: 'e2e-1909', observer_name: 'e2e-1909', timestamp: new Date().toISOString(), snr: 5, rssi: -90,
    decoded: { header: { payloadTypeName: 'GRP_TXT' },
      payload: a.chan ? { type: 'GRP_TXT', channel: a.chan, text: 'x' } : { text: 'x' }, path: { hops: [] } },
  } }), { seq, hash, a: A, b: B, chan: chan || null });
  await page.waitForFunction((h) => !!document.querySelector('.live-feed-item[data-hash="' + h + '"]'), hash, { timeout: 8000 });
}
// The row's inline stripe; tags the element so a rebuild is detectable.
function stripeOf(page, hash) {
  return page.evaluate((h) => {
    const el = document.querySelector('.live-feed-item[data-hash="' + h + '"]');
    el.__e2e1909 = true;
    return el.style.borderLeft;
  }, hash);
}
// Waits for a row for hash that is not the tagged one, and returns its stripe.
async function rebuiltStripe(page, hash) {
  await page.waitForFunction((h) => {
    const el = document.querySelector('.live-feed-item[data-hash="' + h + '"]');
    return el && !el.__e2e1909;
  }, hash, { timeout: 8000 });
  return stripeOf(page, hash);
}
async function press(p, selector) {
  if (p.touch) await p.page.tap(selector); else await p.page.click(selector);
}
async function openControls(p) {
  if (await p.page.$eval('#liveControlsToggle', (e) => e.getAttribute('aria-expanded')) === 'true') return;
  await press(p, '#liveControlsToggle');
  await p.page.waitForSelector('#liveMultibyteToggle', { state: 'visible' });
}
function checkStripe(mode, s, what) {
  if (mode.striped) assert(/^4px solid /.test(s), `${what}: want a 4px stripe, got "${s}"`);
  else assert(s === '', `${what}: want no stripe, got "${s}"`);
}

async function multibyte(browser, vp, mode) {
  await step(`${vp.name} ${mode.name}: a row rebuilt by Multibyte on/off has the new row's stripe`, async () => {
    const p = await openLive(browser, vp, mode, 'light');
    const hash = newHash();
    await send(p.page, hash);
    const fresh = await stripeOf(p.page, hash);
    checkStripe(mode, fresh, 'new row');
    await openControls(p);
    await press(p, '#liveMultibyteToggle');
    await press(p, '#liveMultibyteToggle');
    assert(!(await p.page.$eval('#liveMultibyteToggle', (e) => e.checked)), 'Multibyte should be off again');
    const rebuilt = await rebuiltStripe(p.page, hash);
    assert(rebuilt === fresh, `rebuilt "${rebuilt}" vs new "${fresh}"`);
    assert(!p.errors.length, p.errors.join('; '));
    await p.ctx.close();
  });
}

const CHAN = '#e2e1909';
const CHAN_RGB = 'rgb(0, 170, 0)';
async function channelColour(browser, vp, mode) {
  await step(`${vp.name} ${mode.name}: a rebuilt row keeps the picked channel colour (review N1)`, async () => {
    const p = await openLive(browser, vp, mode, 'light', { [CHAN]: '#00aa00' });
    const hash = newHash();
    await send(p.page, hash, CHAN);
    const fresh = await stripeOf(p.page, hash);
    assert(fresh === '3px solid ' + CHAN_RGB, `new row: want the channel's 3px bar, got "${fresh}"`);
    await openControls(p);
    await press(p, '#liveMultibyteToggle');
    await press(p, '#liveMultibyteToggle');
    const rebuilt = await rebuiltStripe(p.page, hash);
    assert(rebuilt === fresh, `rebuilt "${rebuilt}" vs new "${fresh}"`);
    assert(!p.errors.length, p.errors.join('; '));
    await p.ctx.close();
  });
}

async function themeSwitch(browser, vp, mode) {
  await step(`${vp.name} ${mode.name}: a row rebuilt by a light → dark switch has a new dark row's stripe`, async () => {
    const hash = newHash();
    // The reference: a new row for the same packet on a page that is dark from the start.
    const ref = await openLive(browser, vp, mode, 'dark');
    await send(ref.page, hash);
    const fresh = await stripeOf(ref.page, hash);
    checkStripe(mode, fresh, 'new dark row');
    await ref.ctx.close();

    const p = await openLive(browser, vp, mode, 'light');
    await send(p.page, hash);
    const light = await stripeOf(p.page, hash);
    const before = await p.page.evaluate(() => window.__t1909.refreshes);
    await press(p, '#darkModeToggle');
    await p.page.waitForFunction((n) => document.documentElement.getAttribute('data-theme') === 'dark' &&
      window.__t1909.refreshes > n, before, { timeout: 8000 });
    const rebuilt = await rebuiltStripe(p.page, hash);
    assert(rebuilt === fresh, `rebuilt "${rebuilt}" vs new dark "${fresh}" (light was "${light}")`);
    assert(!p.errors.length, p.errors.join('; '));
    await p.ctx.close();
  });
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`);
      process.exit(1);
    }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`\n=== #1909 Live feed stripe after a rebuild, against ${BASE} ===`);
  const desktop = { name: '1280x800', viewport: { width: 1280, height: 800 } };
  const phone = { name: '375x560 touch', viewport: { width: 375, height: 560 }, touch: true };
  try {
    for (const mode of MODES) await multibyte(browser, desktop, mode);
    for (const mode of MODES) await themeSwitch(browser, desktop, mode);
    for (const mode of MODES) await multibyte(browser, phone, mode);
    for (const mode of [MODES[0], MODES[2]]) await channelColour(browser, desktop, mode);
    await channelColour(browser, phone, MODES[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
