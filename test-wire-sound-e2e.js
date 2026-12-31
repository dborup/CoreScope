#!/usr/bin/env node
'use strict';
// MeshView Wire sound (#1806 part C) in a real browser. The page is served
// from public/ with stubbed APIs and a fake clock, and the audio output is a
// stub that counts tones and, like iOS, starts only inside a tap. 375x560
// touch and 1280x800, light and dark; and Live's volume after a Wire tap.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { settledFeedHeight } = require('./tests/e2e-wire-feed');

const LOCAL = 'http://127.0.0.1:18806';
const ROOT = path.join(__dirname, 'public');
const START = Date.UTC(2026, 11, 1, 12);
const key = n => String(n).padStart(2, '0').repeat(32);
const story = (n, extra = {}) => ({ id: 'e' + n, kind: 'new', at: new Date(START).toISOString(), publicKey: key(n), name: 'Node ' + n, ...extra });
const TYPES = { '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html', '.json': 'application/json' };

async function setup(page, state) {
  await page.route(LOCAL + '/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/config/client') {
      const answer = () => route.fulfill({ json: { wireEnabled: state.wireEnabled !== false, dagi: false } });
      return state.configGate ? state.configGate.then(answer) : answer();
    }
    if (url.pathname === '/api/wire') {
      state.requests++;
      // A held answer (#2003): the request is out, its answer waits for the test.
      // The page may have given up on it by then; a late fulfil is not an error.
      if (state.wireGate) return state.wireGate.then(() => route.fulfill({ json: { enabled: true, dagi: false, window: '24h', asOf: new Date(START).toISOString(), truncated: false, events: state.events } })).catch(() => {});
      if (state.status) return route.fulfill({ status: state.status, body: 'Bad gateway' });
      // "Big news only" is a server filter (big=1), as on the real server.
      const events = url.searchParams.get('big') === '1' ? state.events.filter(e => e.big) : state.events;
      return route.fulfill({ json: { enabled: state.enabled !== false, dagi: false, window: '24h', asOf: new Date(START).toISOString(), truncated: false, events, ...state.extra } });
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!fs.existsSync(file)) return route.fulfill({ status: 204 });
    if (url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(file, 'utf8').replace(/__OG_IMAGE_DIMS__|__OG_PAGE_META__/g, '') });
    }
    return route.fulfill({ path: file, contentType: TYPES[path.extname(file)] });
  });
  // The audio output: every oscillator start is one tone. Like iOS, a
  // context starts suspended and resumes only during a user activation.
  await page.addInitScript(() => {
    // The page asks /api/wire and draws (and may play) in the same task as
    // the answer's json(); a task later that answer is handled. A message
    // port, since the clock is a fake one.
    window.testWire = { asked: 0, handled: 0 };
    const handled = () => { const port = new MessageChannel(); port.port1.onmessage = () => { window.testWire.handled++; port.port1.close(); }; port.port2.postMessage(0); };
    const realFetch = window.fetch;
    window.fetch = function (input) {
      const answer = realFetch.apply(this, arguments);
      if (!String(input && input.url || input).includes('/api/wire?')) return answer;
      window.testWire.asked++;
      return answer.then(response => {
        if (!response.ok) { handled(); return response; }
        const json = response.json.bind(response);
        response.json = () => { const body = json(); body.then(handled, handled); return body; };
        return response;
      }, error => { handled(); throw error; });
    };
    window.testTones = [];
    window.testAudio = { contexts: [], master: null };
    const active = () => !!(navigator.userActivation && navigator.userActivation.isActive);
    function Ctx() {
      const ctx = this;
      ctx.state = 'suspended';
      ctx.currentTime = 0;
      ctx.destination = {};
      const record = { inTap: active(), resumedInTap: false };
      window.testAudio.contexts.push(record);
      ctx.resume = () => {
        if (active()) { ctx.state = 'running'; record.resumedInTap = true; }
        return Promise.resolve();
      };
      ctx.createGain = () => {
        const node = { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
        if (!window.testAudio.master) window.testAudio.master = node.gain;
        return node;
      };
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
const audio = page => page.evaluate(() => ({
  contexts: window.testAudio.contexts.slice(),
  volume: window.testAudio.master && window.testAudio.master.value,
}));
// The edge-drawer gesture hint (#1065) may cover the phone bar; a tap on it
// stores "seen". That is the hint's own key, not Wire sound's.
const storageKeys = page => page.evaluate(() => Object.keys(localStorage).filter(k => !k.startsWith('meshcore-gesture-hints-')).sort());

// One scheduled poll: move the fake clock past the 60 s timer.
async function poll(page, state) {
  const before = state.requests;
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/wire?')),
    page.clock.fastForward(61000),
  ]);
  assert.equal(state.requests, before + 1);
  await answersHandled(page);
}

// Every answer the page asked for is drawn, so its tone has played or never
// will: a check for no tone needs this as much as one for a tone.
const answersHandled = page => page.waitForFunction(() => window.testWire.asked > 0 && window.testWire.asked === window.testWire.handled);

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
    const storageBefore = await storageKeys(page);

    // A checkbox, like "Announce new lines": on and off show by more than colour.
    const sound = page.getByRole('checkbox', { name: 'Tone for new lines' });
    assert.equal(await sound.isChecked(), false, `${label}: off at every visit`);
    assert(await sound.isVisible(), `${label}: in view, not behind Filters`);
    if (phone) {
      const feed = await settledFeedHeight(page);
      assert(feed >= 300, `${label}: at least 300 px of feed beside the tone control (${feed})`);
    }
    const box = await page.locator('.wire-sound').boundingBox();
    assert(box.height >= 44 && box.width >= 44, `${label}: 44 px target ${JSON.stringify(box)}`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${label}: no sideways scroll`);

    // No tone before the tap, even for a new line.
    state.events = [...state.events, story(3)];
    await poll(page, state);
    assert.equal((await tones(page)).length, 0, `${label}: none before the tap`);

    // The iPhone rule: the tap itself starts the audio, before any poll.
    assert.equal((await audio(page)).contexts.length, 0, `${label}: no audio context before the tap`);
    await tap(sound);
    assert.equal(await sound.isChecked(), true);
    const tapped = await audio(page);
    assert.equal(tapped.contexts.length, 1, `${label}: the tap creates the context`);
    assert(tapped.contexts[0].inTap && tapped.contexts[0].resumedInTap, `${label}: created and resumed inside the tap ${JSON.stringify(tapped.contexts)}`);

    // The tap plays nothing for the lines already there.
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

    // #2003: an answer already in flight when the tab hides must not be drawn
    // or played either. The block above never has one: the poll timer is
    // stopped first, so a page that handles answers while hidden stayed green.
    state.events = [...state.events, story(12)];
    let release;
    state.wireGate = new Promise(resolve => { release = resolve; });
    const out = state.requests;
    await page.clock.fastForward(61000);
    while (state.requests === out) await new Promise(r => setTimeout(r, 20)); // real time: the page's clock is the fake one
    assert.equal(state.requests, out + 1, `${label}: the poll is out`);
    await page.evaluate(() => { window.testHidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    state.wireGate = null;
    release();
    await answersHandled(page);
    assert.equal((await tones(page)).length, 1, `${label}: no tone for an answer that arrives in a hidden tab`);
    assert.equal(await page.locator('.wire-line', { hasText: 'Node 12' }).count(), 0, `${label}: no line drawn for an answer that arrives in a hidden tab`);
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/wire?')),
      page.evaluate(() => { window.testHidden = false; document.dispatchEvent(new Event('visibilitychange')); }),
    ]);
    await page.locator('.wire-line', { hasText: 'Node 12' }).waitFor();
    await poll(page, state);
    assert.equal((await tones(page)).length, 1, `${label}: still none after the return`);

    // Big news: one lower tone.
    state.events = [...state.events, story(10), story(11, { kind: 'back', awayDays: 40, big: true })];
    await poll(page, state);
    heard = await tones(page);
    assert.equal(heard.length, 2);
    assert(heard[1].hz < normal, `${label}: big news is lower (${heard[1].hz} < ${normal})`);
    for (let i = 1; i < heard.length; i++) assert(heard[i].at - heard[i - 1].at >= 30000, `${label}: at most one in 30 s`);

    // Turning it off stops tones; nothing was saved anywhere.
    await tap(sound);
    assert.equal(await sound.isChecked(), false);
    state.events = [...state.events, story(12)];
    await poll(page, state);
    assert.equal((await tones(page)).length, 2, `${label}: off again`);
    assert.deepEqual(await storageKeys(page), storageBefore, `${label}: no localStorage`);
    assert.equal((await audio(page)).contexts.length, 1, `${label}: one audio context`);
    assert.equal(await page.evaluate(() => location.hash), '#/wire', `${label}: no URL state`);

    // A new visit starts off.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').first().waitFor();
    assert.equal(await page.getByRole('checkbox', { name: 'Tone for new lines' }).isChecked(), false, `${label}: off after reload`);
    if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, `wire-sound-${viewport.width}-${colorScheme}.png`) });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

// Review F1/F2: Live saved volume 0.8 and its sound on. The tone is turned
// on in the Wire before Live is opened: the tone plays at 0.8 from the first
// tap, and Live then shows and plays 0.8. Nothing is written.
async function liveVolume(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const state = { requests: 0, events: [story(1)] };
  await setup(page, state);
  await page.addInitScript(() => {
    if (sessionStorage.getItem('test-seeded')) return;
    sessionStorage.setItem('test-seeded', '1');
    localStorage.setItem('live-audio-volume', '0.8');
    localStorage.setItem('live-audio-enabled', 'true');
  });
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').first().waitFor();
    await page.getByRole('checkbox', { name: 'Tone for new lines' }).tap();
    assert.equal((await audio(page)).volume, 0.8, 'the tone uses Live saved volume from the first tap');
    await page.evaluate(() => { location.hash = '#/live'; });
    // MeshAudio.restore() has run once Live's audio toggle shows the saved "on".
    await page.waitForFunction(() => { const t = document.getElementById('liveAudioToggle'); return t && t.checked; });
    assert.equal(await page.locator('#audioVolSlider').inputValue(), '80', 'Live shows its saved volume');
    assert.equal((await page.locator('#audioVolVal').textContent()).trim(), '80');
    const after = await audio(page);
    assert.equal(after.volume, 0.8, 'Live plays its saved volume');
    assert.equal(after.contexts.length, 1, 'one shared audio context');
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem('live-audio-volume'), localStorage.getItem('live-audio-enabled')]), ['0.8', 'true']);
  } finally { await context.close(); }
}

// Review 2 F2: a filter change shows lines that were not in the last
// snapshot, but they are old news: no tone. Turning "Big news only" on and
// off again brings back two lines that the tone has not seen.
async function filterChange(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const state = { requests: 0, events: [story(1), story(2, { kind: 'back', awayDays: 40, big: true }), story(3)] };
  await setup(page, state);
  await page.clock.install({ time: START });
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').nth(2).waitFor();
    await page.getByRole('checkbox', { name: 'Tone for new lines' }).click();
    await poll(page, state);
    const big = page.getByRole('checkbox', { name: 'Big news only' });
    await Promise.all([page.waitForResponse(r => r.url().includes('big=1')), big.click()]);
    await page.waitForFunction(() => document.querySelectorAll('.wire-line').length === 1);
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/wire?') && !r.url().includes('big=1')), big.click()]);
    await page.waitForFunction(() => document.querySelectorAll('.wire-line').length === 3);
    await answersHandled(page);
    assert.deepEqual(await tones(page), [], 'a filter change played a tone for the lines it brought back');
    await poll(page, state);
    assert.deepEqual(await tones(page), [], 'the next poll after a filter change played a tone');
    // A really new line after that still plays: the filter change only made
    // that one answer old.
    state.events = [...state.events, story(4)];
    await poll(page, state);
    assert.equal((await tones(page)).length, 1, 'a new line after the filter change is still heard');
  } finally { await context.close(); }
}

const ago = minutes => new Date(START - minutes * 60000).toISOString();
const liftedLine = (id, minutes, links) => ({ id, kind: 'lifted', at: ago(minutes), big: true, links, since: ago(minutes + 120) });

// Part B's rule for a new line (#1806 R1, R4), as the count and the
// announcement follow it. The server's history walk runs after a start
// (liftedPending): the LIFTED lines of the first answer after it are hours
// old, also after a failed poll while the server restarted. A role line
// that comes half an hour late and a group line at its quarter's start are
// new, although a newer line is shown.
async function partBRule(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const state = { requests: 0, events: [], extra: { liftedPending: true } };
  await setup(page, state);
  await page.clock.install({ time: START });
  const shown = text => page.locator('.wire-line', { hasText: text }).waitFor();
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.getByText('Nothing new in this window.').waitFor();
    await page.getByRole('checkbox', { name: 'Tone for new lines' }).click();
    await poll(page, state);

    // The walk ends: its LIFTED line, the only line shown, is history.
    state.events = [liftedLine('lift-1', 60, 9)];
    state.extra = {};
    await poll(page, state);
    await shown('9 unusually long links');
    assert.deepEqual(await tones(page), [], 'an old LIFTED line played a tone as the walk ended');

    // The server restarts: failed polls, an answer while it walks, then the
    // answer after the walk with another LIFTED line it found.
    state.status = 502;
    await poll(page, state);
    await poll(page, state);
    state.status = 0;
    state.extra = { liftedPending: true };
    await poll(page, state);
    await shown('9 unusually long links');
    state.events = [liftedLine('lift-1', 60, 9), liftedLine('lift-2', 50, 11)];
    state.extra = {};
    await poll(page, state);
    await shown('11 unusually long links');
    assert.deepEqual(await tones(page), [], 'an old LIFTED line played a tone after a failed poll');

    // A role change, older than the newest line shown, is still news.
    state.events = [...state.events, story(1, { id: 'role-late', kind: 'role', at: ago(55), role: 'room', name: 'Town' })];
    await poll(page, state);
    await shown('Town is now a room server');
    assert.equal((await tones(page)).length, 1, 'a late role line played no tone');

    // A group line has its quarter's start as its time.
    await page.clock.fastForward(31000);
    state.events = [...state.events, { id: 'group-late', kind: 'new', at: ago(58), count: 8, kommune: '0851' }];
    await poll(page, state);
    await shown('8 nodes heard for the first time');
    assert.equal((await tones(page)).length, 2, 'a late group line played no tone');
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

// #1863: an opening's LIFTED line has the running hour's start as its time
// (the end of its second lifted hour). It plays although a line from later
// in that hour is already shown: the tone uses the page's rule with the
// answer's server time (asOf), as the "new lines" count does.
async function liftedOfTheRunningHour(browser, viewport) {
  const phone = viewport.width < 500;
  const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const at = minutes => new Date(START + minutes * 60000).toISOString();
  const later = story(2, { at: at(10) });
  const state = { requests: 0, events: [story(1), later], extra: { asOf: at(20) } };
  await setup(page, state);
  await page.clock.install({ time: START + 20 * 60000 });
  const label = `${viewport.width}x${viewport.height}`;
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').nth(1).waitFor();
    const sound = page.getByRole('checkbox', { name: 'Tone for new lines' });
    await (phone ? sound.tap() : sound.click());
    await poll(page, state);
    state.events = [story(1), { id: 'lift-1863', kind: 'lifted', at: at(0), big: true, links: 5, since: at(-120) }, later];
    state.extra = { asOf: at(21) };
    await poll(page, state);
    await page.locator('.wire-line', { hasText: 'Lifted conditions: 5' }).waitFor();
    const heard = await tones(page);
    assert.equal(heard.length, 1, `${label}: a LIFTED line of the running hour played no tone`);
    assert.equal(heard[0].hz, await page.evaluate(() => window.WireSound.TONES.big), `${label}: LIFTED is big news`);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

// #1863: page and tone share one baseline while the reader is scrolled up:
// the lines shown and the lines held. A LIFTED line older than a held line
// (and before the running hour) is old for both: it joins the list without
// a tone and without raising the "new lines" count. One newer than every
// line is new for both.
async function heldBaseline(browser, viewport) {
  const phone = viewport.width < 500;
  const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const at = minutes => new Date(START + minutes * 60000).toISOString();
  const lines = Array.from({ length: 40 }, (_, i) => story(i + 1, { at: at(i) }));
  const held = story(60, { at: at(60), name: 'Held node' });
  const lift = (id, minutes, links) => ({ id, kind: 'lifted', at: at(minutes), big: true, links, since: at(minutes - 120) });
  const state = { requests: 0, events: lines, extra: { asOf: at(180) } };
  await setup(page, state);
  await page.clock.install({ time: START + 180 * 60000 });
  const label = `${viewport.width}x${viewport.height}`;
  const count = () => page.locator('.wire-actions .wire-button', { hasText: /new line/ }).textContent();
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').nth(39).waitFor();
    const sound = page.getByRole('checkbox', { name: 'Tone for new lines' });
    await (phone ? sound.tap() : sound.click());
    await page.locator('.wire-scroll').evaluate(el => { el.scrollTop = 0; });
    await page.waitForFunction(() => document.querySelector('.wire-scroll').scrollTop === 0);

    state.events = [...lines, held];
    await poll(page, state);
    await page.getByRole('button', { name: '1 new line' }).waitFor();
    assert.equal((await tones(page)).length, 1, `${label}: the held line played no tone`);

    // Older than the held line, newer than every line shown.
    state.events = [...lines, lift('lift-old', 50, 7), held];
    await poll(page, state);
    await page.waitForFunction(() => /Lifted conditions: 7/.test(document.querySelector('.wire-list').textContent) ||
      /2 new lines/.test(document.querySelector('.wire-actions').textContent));
    assert.equal(await count(), '1 new line', `${label}: a LIFTED line older than a held line was counted as new`);
    assert.equal((await tones(page)).length, 1, `${label}: a LIFTED line older than a held line played a tone`);

    // Newer than every line: new for both.
    state.events = [...lines, lift('lift-old', 50, 7), held, lift('lift-new', 70, 8)];
    await poll(page, state);
    await page.getByRole('button', { name: '2 new lines' }).waitFor();
    const heard = await tones(page);
    assert.equal(heard.length, 2, `${label}: a LIFTED line newer than every line played no tone`);
    assert.equal(heard[1].hz, await page.evaluate(() => window.WireSound.TONES.big));
    assert.equal(await page.locator('.wire-scroll').evaluate(el => el.scrollTop), 0, `${label}: the reader was moved`);
    if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, `wire-held-${label}.png`) });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

// Review 3 N3: the server says the Wire is off after the tone was turned on.
// The tone turns off with it and its control is hidden, like on a visit
// that finds the Wire off.
async function turnedOffLater(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const state = { requests: 0, events: [story(1)] };
  await setup(page, state);
  await page.clock.install({ time: START });
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').first().waitFor();
    const sound = page.getByRole('checkbox', { name: 'Tone for new lines' });
    await sound.tap();
    assert.equal(await sound.isChecked(), true);
    state.enabled = false;
    await poll(page, state);
    await page.getByText('The operator has not turned on MeshView Wire.').waitFor();
    assert.equal(await page.locator('.wire-sound').getAttribute('hidden'), '', 'the tone control is not hidden');
    assert.equal(await page.locator('.wire-sound input').isChecked(), false, 'the tone stayed on with the Wire off');
  } finally { await context.close(); }
}

// Review 3 N2: Tab follows the screen. On a phone the row is Filters, Tone,
// Pause; on the desktop the tone is the last control on the screen and for
// Tab. Turning the phone moves it.
async function tabOrder(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 560 } });
  const page = await context.newPage();
  const state = { requests: 0, events: [story(1)] };
  await setup(page, state);
  const name = () => page.evaluate(() => {
    const el = document.activeElement;
    return (el.closest('label') || el).textContent.trim();
  });
  const tabs = async (from, n) => {
    await page.locator(from).focus();
    const seen = [await name()];
    for (let i = 0; i < n; i++) { await page.keyboard.press('Tab'); seen.push(await name()); }
    return seen;
  };
  const phone = async () => {
    assert.deepEqual(await tabs('.wire-filters-toggle', 2), ['Filters', 'Tone for new lines', 'Pause'], 'phone Tab order');
    const [f, t, p] = await Promise.all(['.wire-filters-toggle', '.wire-sound', '.wire-pause'].map(sel => page.locator(sel).boundingBox()));
    assert(f.x < t.x && t.x < p.x && Math.abs(f.y - p.y) < 2 && Math.abs(t.y - p.y) < 2, `phone screen order ${JSON.stringify([f, t, p])}`);
  };
  const desktop = async () => {
    assert.deepEqual(await tabs('.wire-pause', 2), ['Pause', 'Wall display', 'Tone for new lines'], 'desktop Tab order');
    const controls = await page.locator('.wire-controls').evaluate(bar => {
      const boxes = [...bar.querySelectorAll('button, label')].filter(el => el.offsetParent).map(el => el.getBoundingClientRect());
      const tone = bar.querySelector('.wire-sound').getBoundingClientRect();
      return boxes.every(b => b.top < tone.top - 2 || (Math.abs(b.top - tone.top) < 2 && b.left <= tone.left));
    });
    assert(controls, 'the tone is not the last control on the desktop screen');
  };
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-line').first().waitFor();
    await page.locator('.wire-sound').waitFor();
    await phone();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction(() => document.querySelector('.wire-controls').lastElementChild.matches('.wire-sound'));
    await desktop();
    if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, 'wire-sound-tab-1280.png') });
    await page.setViewportSize({ width: 375, height: 560 });
    await page.waitForFunction(() => document.querySelector('.wire-sound').nextElementSibling?.matches('.wire-pause'));
    await phone();
    if (process.env.WIRE_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.WIRE_SCREENSHOT_DIR, 'wire-sound-tab-375.png') });
    // #1863: the move keeps the focus. With the tone box focused, crossing
    // 640 px either way leaves the focus on the box, so Tab goes on from it.
    const box = '.wire-sound input';
    await page.locator(box).focus();
    for (const [width, height, placed] of [[1280, 800, "document.querySelector('.wire-controls').lastElementChild.matches('.wire-sound')"],
      [375, 560, "document.querySelector('.wire-sound').nextElementSibling?.matches('.wire-pause')"]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(placed);
      assert.equal(await page.evaluate(sel => document.activeElement === document.querySelector(sel), box), true,
        `the tone box lost the focus when the width became ${width} px`);
    }
    await page.keyboard.press('Tab');
    assert.equal(await name(), 'Pause', 'Tab after the move');
  } finally { await context.close(); }
}

// Review 2 F3, F4: the Wire off on the server. While the config is still
// loading and after it says off, the tone control is not shown, a click on
// it (forced through the hidden box) makes no audio context, and the Wire
// asks nothing. The control is part of the controls bar that the Wire-off
// state hides, not of the status row next to "has not turned on".
async function wireOff(browser) {
  const context = await browser.newContext({ viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  let release;
  const state = { requests: 0, events: [story(1)], wireEnabled: false, configGate: new Promise(r => { release = r; }) };
  await setup(page, state);
  try {
    await page.goto(LOCAL + '/#/wire', { waitUntil: 'domcontentloaded' });
    await page.locator('.wire-sound').waitFor({ state: 'attached' });
    const offChecks = async when => {
      assert.equal(await page.locator('.wire-sound').isVisible(), false, `${when}: the tone control is shown`);
      await page.evaluate(() => document.querySelector('.wire-sound input').click());
      assert.equal(await page.locator('.wire-sound input').isChecked(), false, `${when}: the hidden box stayed ticked`);
      assert.equal((await audio(page)).contexts.length, 0, `${when}: an audio context was made`);
    };
    await offChecks('config still loading');
    release();
    await page.getByText('The operator has not turned on MeshView Wire.').waitFor();
    await offChecks('the Wire off');
    assert.equal(await page.locator('.wire-controls .wire-sound').count(), 1, 'the tone control is outside the controls bar');
    assert.equal(state.requests, 0, 'the Wire off asked /api/wire');
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    for (const viewport of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
      for (const scheme of ['light', 'dark']) await scenario(browser, viewport, scheme);
    }
    await liveVolume(browser);
    await filterChange(browser);
    await wireOff(browser);
    await partBRule(browser);
    for (const viewport of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) await liftedOfTheRunningHour(browser, viewport);
    for (const viewport of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) await heldBaseline(browser, viewport);
    await turnedOffLater(browser);
    await tabOrder(browser);
    console.log('MeshView Wire sound browser tests passed (375x560 touch, 1280x800, light and dark; Live volume after a Wire tap; filter change; Wire off; walk end, failed poll and late lines; Wire turned off later; Tab order and focus across 640 px; one baseline for page and tone while scrolled up)');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
