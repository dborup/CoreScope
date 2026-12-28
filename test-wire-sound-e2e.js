#!/usr/bin/env node
'use strict';
// MeshView Wire sound (#1806 part C) in a real browser. The page is served
// from public/ with stubbed APIs and a fake clock, and the audio output is a
// stub that counts tones. 375x560 touch and 1280x800, light and dark.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const LOCAL = 'http://127.0.0.1:18806';
const ROOT = path.join(__dirname, 'public');
const START = Date.UTC(2026, 11, 1, 12);
const key = n => String(n).padStart(2, '0').repeat(32);
const story = (n, extra = {}) => ({ id: 'e' + n, kind: 'new', at: new Date(START).toISOString(), publicKey: key(n), name: 'Node ' + n, ...extra });
const TYPES = { '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html', '.json': 'application/json' };

async function setup(page, state) {
  await page.route(LOCAL + '/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/config/client') return route.fulfill({ json: { wireEnabled: true, dagi: false } });
    if (url.pathname === '/api/wire') {
      state.requests++;
      return route.fulfill({ json: { enabled: true, dagi: false, window: '24h', asOf: new Date(START).toISOString(), truncated: false, events: state.events } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!fs.existsSync(file)) return route.fulfill({ status: 204 });
    if (url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(file, 'utf8').replace(/__OG_IMAGE_DIMS__|__OG_PAGE_META__/g, '') });
    }
    return route.fulfill({ path: file, contentType: TYPES[path.extname(file)] });
  });
  // The audio output: every oscillator start is one tone.
  await page.addInitScript(() => {
    window.testTones = [];
    function Ctx() {
      const ctx = this;
      ctx.state = 'running';
      ctx.currentTime = 0;
      ctx.destination = {};
      ctx.resume = () => Promise.resolve();
      ctx.createGain = () => ({ gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} });
      ctx.createOscillator = () => {
        const osc = { frequency: { value: 0 }, connect() {}, stop() {}, start() { window.testTones.push({ hz: osc.frequency.value, at: Date.now() }); } };
        return osc;
      };
    }
    window.AudioContext = Ctx;
    window.webkitAudioContext = Ctx;
  });
}

const tones = page => page.evaluate(() => window.testTones.slice());

// One scheduled poll: move the fake clock past the 60 s timer.
async function poll(page, state) {
  const before = state.requests;
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/wire?')),
    page.clock.fastForward(61000),
  ]);
  assert.equal(state.requests, before + 1);
  await page.waitForTimeout(50);
}

async function scenario(browser, viewport, colorScheme) {
  const phone = viewport.width < 500;
  const context = await browser.newContext({ viewport, colorScheme, isMobile: phone, hasTouch: phone });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const state = { requests: 0, events: [story(1), story(2)] };
  await setup(page, state);
  await page.clock.install({ time: START });
  const tap = loc => (phone ? loc.tap() : loc.click());
  const label = `${viewport.width}x${viewport.height} ${colorScheme}`;
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').nth(1).waitFor();
    const storageBefore = await page.evaluate(() => Object.keys(localStorage).sort());

    const sound = page.getByRole('button', { name: 'Tone for new lines' });
    assert.equal(await sound.getAttribute('aria-pressed'), 'false', `${label}: off at every visit`);
    const box = await sound.boundingBox();
    assert(box.height >= 44 && box.width >= 44, `${label}: 44 px target ${JSON.stringify(box)}`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${label}: no sideways scroll`);

    // No tone before the tap, even for a new line.
    state.events = [...state.events, story(3)];
    await poll(page, state);
    assert.equal((await tones(page)).length, 0, `${label}: none before the tap`);

    // The tap plays nothing for the lines already there.
    await tap(sound);
    assert.equal(await sound.getAttribute('aria-pressed'), 'true');
    await poll(page, state);
    assert.equal((await tones(page)).length, 0, `${label}: none for old lines`);

    // Three fresh lines in one answer: one tone.
    state.events = [...state.events, story(4), story(5), story(6)];
    await poll(page, state);
    let heard = await tones(page);
    assert.equal(heard.length, 1, `${label}: one tone for one answer`);
    const normal = heard[0].hz;

    // After a reconnect: the backlog is old. Leave the 30 s gap first, so
    // only the reconnect rule can keep it quiet.
    await page.clock.fastForward(31000);
    state.events = [...state.events, story(7)];
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/wire?')),
      page.evaluate(() => dispatchEvent(new Event('corescope:ws-open'))),
    ]);
    await page.locator('.wire-line', { hasText: 'Node 7' }).waitFor();
    await poll(page, state);
    assert.equal((await tones(page)).length, 1, `${label}: none after a reconnect`);

    // While paused, and those lines stay old after Resume.
    await tap(page.getByRole('button', { name: 'Pause' }));
    state.events = [...state.events, story(8)];
    await poll(page, state);
    await tap(page.getByRole('button', { name: 'Resume' }));
    await page.locator('.wire-line', { hasText: 'Node 8' }).waitFor();
    await poll(page, state);
    assert.equal((await tones(page)).length, 1, `${label}: none while paused`);

    // In a hidden tab nothing is asked; on return the lines are old.
    await page.evaluate(() => {
      window.testHidden = true;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.testHidden });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    state.events = [...state.events, story(9)];
    const asked = state.requests;
    await page.clock.fastForward(130000);
    assert.equal(state.requests, asked, `${label}: no request while hidden`);
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/wire?')),
      page.evaluate(() => { window.testHidden = false; document.dispatchEvent(new Event('visibilitychange')); }),
    ]);
    await page.locator('.wire-line', { hasText: 'Node 9' }).waitFor();
    await poll(page, state);
    assert.equal((await tones(page)).length, 1, `${label}: none for a hidden tab`);

    // Big news: one lower tone.
    state.events = [...state.events, story(10), story(11, { kind: 'back', awayDays: 40, big: true })];
    await poll(page, state);
    heard = await tones(page);
    assert.equal(heard.length, 2);
    assert(heard[1].hz < normal, `${label}: big news is lower (${heard[1].hz} < ${normal})`);
    for (let i = 1; i < heard.length; i++) assert(heard[i].at - heard[i - 1].at >= 30000, `${label}: at most one in 30 s`);

    // Turning it off stops tones; nothing was saved anywhere.
    await tap(sound);
    assert.equal(await sound.getAttribute('aria-pressed'), 'false');
    state.events = [...state.events, story(12)];
    await poll(page, state);
    assert.equal((await tones(page)).length, 2, `${label}: off again`);
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).sort()), storageBefore, `${label}: no localStorage`);
    assert.equal(await page.evaluate(() => location.hash), '#/wire', `${label}: no URL state`);

    // A new visit starts off.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Tone for new lines' }).getAttribute('aria-pressed'), 'false', `${label}: off after reload`);
    if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, `wire-sound-${viewport.width}-${colorScheme}.png`) });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const viewport of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
      for (const scheme of ['light', 'dark']) await scenario(browser, viewport, scheme);
    }
    console.log('MeshView Wire sound browser tests passed (375x560 touch, 1280x800, light and dark)');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
