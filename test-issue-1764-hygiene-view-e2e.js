#!/usr/bin/env node
/**
 * E2E (#1764): Analytics › Scopes › Hygiene as "How messages are sent": two
 * button rows (All / Channel / Direct, 24 h / 7 days / 30 days), two
 * headline numbers, one bar per hash size, then "All numbers" and "How this
 * is counted", both closed. The table itself is covered by
 * test-issue-1045-message-hash-scope-e2e.js.
 *
 * Runs against BASE_URL (a local server; never prod).
 *   1. A fixed answer in the server's shape (answered in the browser), at
 *      375x560 and 360x640 (touch, from a cold start on Home with real taps)
 *      and 1280x800, light and dark: the order of the parts, the default
 *      All and 7 days with aria-pressed, the numbers and the bars' text,
 *      the bars' lengths as shares of all messages, the colours from the
 *      theme's variables, 44 px buttons on a phone, no sideways scroll, the
 *      numbers and all three bars within two screens; a tap on Channel and
 *      30 days puts htype= and hwin= in the address and shows channel
 *      messages' own coverage.
 *   2. The 60 s refresh (Playwright's clock): a newer answer is drawn, and
 *      the choice, the open fold and the keyboard focus survive.
 *   3. A bad value in the address falls back to All and 7 days and leaves
 *      the address; Space on a focused button chooses it and keeps the focus.
 *   4. A failed refresh is said under the bars.
 *   5. Real server: the default view's numbers equal the API's.
 *   6. A late answer after another Scopes view was chosen writes nothing
 *      to the address (review F5).
 * On a phone, the two button rows are also measured with a narrow font
 * forced, so the 44 px check does not depend on the machine's fonts (F1).
 *
 * Optional SCREENSHOT_DIR writes one screenshot per viewport and theme. */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=scopes&sub=hygiene';
const API = '/api/analytics/message-hash-scope';
const SEL = '#scopes-message-hash-scope';

const counts = (o) => Object.assign({ total: 0, oneByte: 0, noScope: 0, both: 0, unknownHashSize: 0, unknownScope: 0,
  twoByte: 0, threeByte: 0, twoByteNoScope: 0, threeByteNoScope: 0 }, o);
// 7 days: no 3-byte message; the database holds 3.2 days of everything but
// all 7 of channel messages. 30 days: 14.4 days of channel messages.
const FIXED = {
  generatedAt: new Date().toISOString(), ageSeconds: 40, refreshing: false, building: false,
  windows: [
    { window: '24h', days: 1, since: '', coveredDays: 1, complete: true, channelCoveredDays: 1, directRouted: 7,
      channel: counts({ total: 1000, oneByte: 200, both: 150, twoByte: 700, twoByteNoScope: 200, threeByte: 100, threeByteNoScope: 20, noScope: 370 }),
      direct: counts({ total: 500, oneByte: 100, both: 50, twoByte: 300, twoByteNoScope: 100, threeByte: 100, threeByteNoScope: 30, noScope: 180 }),
      all: counts({ total: 1500, oneByte: 300, both: 200, twoByte: 1000, twoByteNoScope: 300, threeByte: 200, threeByteNoScope: 50, noScope: 550 }) },
    { window: '7d', days: 7, since: '', coveredDays: 3.2, complete: false, channelCoveredDays: 7, directRouted: 20,
      channel: counts({ total: 4000, oneByte: 800, both: 400, twoByte: 3200, twoByteNoScope: 800, noScope: 1200 }),
      direct: counts({ total: 1000, oneByte: 200, both: 100, twoByte: 800, twoByteNoScope: 200, noScope: 300 }),
      all: counts({ total: 5000, oneByte: 1000, both: 500, twoByte: 4000, twoByteNoScope: 1000, noScope: 1500 }) },
    { window: '30d', days: 30, since: '', coveredDays: 3.2, complete: false, channelCoveredDays: 14.4, directRouted: 20,
      channel: counts({ total: 5000, oneByte: 1000, both: 500, twoByte: 4000, twoByteNoScope: 2000, noScope: 2500 }),
      direct: counts({ total: 3000, oneByte: 1000, both: 500, twoByte: 2000, twoByteNoScope: 1000, noScope: 1500 }),
      all: counts({ total: 8000, oneByte: 2000, both: 1000, twoByte: 6000, twoByteNoScope: 3000, noScope: 4000 }) },
  ],
};
const clone = (o) => JSON.parse(JSON.stringify(o));
// #1764 review F2: when a larger hash helps (firmware docs/faq.md 3.9.1, 3.9.6).
const LEAD = 'A 2- or 3-byte hash means fewer mix-ups between nodes in a path, once most repeaters in your area run firmware 1.14 or newer; ' +
  'older ones drop such messages. A scope lets repeaters that are set up for it keep a message in its region.';
// #1764 review F1: a narrow font, forced. A condensed family where one is
// installed, and negative letter spacing so the text is narrow on any machine.
const NARROW_CSS = SEL + ' * { font-family: "Liberation Sans Narrow", "DejaVu Sans Condensed", "Arial Narrow", sans-serif !important; ' +
  'font-stretch: condensed !important; letter-spacing: -1px !important; }';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// answers: the answers in turn, the last one repeated.
async function fixedPage(browser, ctxOpts, theme, answers) {
  const ctx = await browser.newContext(ctxOpts);
  // The gesture tips are marked seen, so no tip covers the view on a phone.
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem('meshcore-theme', t);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    } catch (_) {}
  }, theme);
  const served = { n: 0 };
  await ctx.route((url) => url.pathname === API, (route) => {
    const body = answers[Math.min(served.n, answers.length - 1)];
    served.n++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors, served };
}

const waitForView = (page) => page.waitForSelector(SEL + ' .mhs-bars', { timeout: 30000 });
const pressed = (page) => page.$$eval(SEL + ' .req-an-switch-btn[aria-pressed="true"]', (els) => els.map((e) => e.textContent));
const texts = (page, sel) => page.$$eval(SEL + ' ' + sel, (els) => els.map((e) => e.textContent));
const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));

async function checkLayout(browser, label, ctxOpts, theme) {
  const { ctx, page, errors } = await fixedPage(browser, ctxOpts, theme, [FIXED]);
  const { width, height } = ctxOpts.viewport;
  const touch = !!ctxOpts.hasTouch;
  const tap = (sel) => tapWhenSettled(page, sel, { minHeight: 44 });
  if (touch) {
    await step(label + ': cold start on Home, real taps More → Analytics → Scopes → Hygiene', async () => {
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="analytics"]');
      await page.waitForFunction(() => { const b = document.querySelector('.tab-btn[data-tab="scopes"]'); return b && !b.hidden; }, null, { timeout: 15000 });
      await tapWhenSettled(page, '.tab-btn[data-tab="scopes"]', { minHeight: 24 });
      await page.waitForSelector('#scopesSubtabs [data-subtab="hygiene"]', { timeout: 15000 });
      await tapWhenSettled(page, '#scopesSubtabs [data-subtab="hygiene"]', { minHeight: 24 });
      await waitForView(page);
    });
  } else {
    await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
    await waitForView(page);
  }

  await step(label + ': the parts in order, All and 7 days by default, the numbers and the bars in words', async () => {
    const parts = await page.$$eval(SEL + ' > *', (els) => els.map((e) => e.className));
    assert.deepEqual(parts, ['mhs-title', 'mhs-lead', 'mhs-controls', 'mhs-headlines', 'mhs-bars', 'text-muted mhs-notes', 'mhs-fold', 'mhs-fold']);
    assert.deepEqual(await texts(page, '.mhs-title'), ['How messages are sent']);
    assert.deepEqual(await texts(page, '.mhs-lead'), [LEAD]);
    assert.deepEqual(await pressed(page), ['All', '7 days']);
    const hp = await hashParams(page);
    assert.ok(!('htype' in hp) && !('hwin' in hp), 'the defaults are not in the address: ' + JSON.stringify(hp));
    assert.deepEqual(await page.$$eval(SEL + ' .req-an-switch', (els) => els.map((e) => e.getAttribute('aria-label'))), ['Message type', 'Period']);
    assert.deepEqual(await texts(page, '.mhs-hl-label'), ['Sent with a 1-byte hash', 'Sent without a scope']);
    assert.deepEqual(await texts(page, '.mhs-hl-value'), ['20.0%', '30.0%']);
    assert.deepEqual(await texts(page, '.mhs-hl-coverage'), ['only 3.2 days of data', 'only 3.2 days of data'],
      'the chosen period\'s coverage by its numbers (review F3)');
    assert.deepEqual(await texts(page, '.mhs-hl-compare-item'),
      ['24 h: 20.0%', '30 days: 25.0% (only 3.2 days of data)', '24 h: 36.7%', '30 days: 50.0% (only 3.2 days of data)']);
    assert.deepEqual(await texts(page, '.mhs-legend-item'), ['With a scope', 'Without a scope']);
    assert.deepEqual(await texts(page, '.mhs-msgs'), ['5,000 messages in 7 days'], 'said once in sight: by the numbers just above');
    assert.deepEqual(await texts(page, '.mhs-bar-left'), ['1-byte · 20.0% of messages', '2-byte · 80.0% of messages', '3-byte · no messages']);
    assert.deepEqual(await texts(page, '.mhs-bar-right'), ['50.0% of them without a scope', '25.0% of them without a scope', '']);
    assert.equal(await page.locator(SEL + ' .mhs-bar-row[data-size="3"] .mhs-bar').count(), 0, 'a size with no messages has no bar');
    assert.deepEqual(await page.$$eval(SEL + ' .mhs-bar-row .sr-only', (els) => els.map((e) => e.textContent)), [
      '1-byte: 1,000 of 5,000 messages, 20.0%. With a scope: 500. Without a scope: 500, 50.0% of them.',
      '2-byte: 4,000 of 5,000 messages, 80.0%. With a scope: 3,000. Without a scope: 1,000, 25.0% of them.',
      '3-byte: no messages in 7 days.',
    ], 'each bar has its numbers as text for a screen reader');
    assert.deepEqual(await page.$$eval(SEL + ' .mhs-fold', (els) => els.map((e) => [e.dataset.key, e.open, e.querySelector('summary').textContent])),
      [['all-numbers', false, 'All numbers'], ['how', false, 'How this is counted']]);
    assert.equal(await page.locator(SEL + ' .mhs-fold[data-key="all-numbers"] table.mhs-table tbody').count(), 3, 'the table is inside All numbers');
  });

  await step(label + ': bar lengths are shares of all messages; colours from the theme', async () => {
    const segs = await page.$$eval(SEL + ' .mhs-bar', (bars) => bars.map((b) => {
      const w = b.getBoundingClientRect().width;
      return Array.from(b.children).map((s) => [s.classList.contains('mhs-seg-scoped') ? 'scoped' : 'unscoped', Math.round(s.getBoundingClientRect().width / w * 1000) / 10]);
    }));
    assert.deepEqual(segs, [[['scoped', 10], ['unscoped', 10]], [['scoped', 60], ['unscoped', 20]]], 'first with a scope, then without');
    const col = await page.evaluate((sel) => {
      const probe = document.createElement('span');
      document.body.appendChild(probe);
      const resolve = (v) => { probe.style.color = 'var(' + v + ')'; return getComputedStyle(probe).color; };
      const out = { success: resolve('--success'), warning: resolve('--warning') };
      probe.remove();
      const s = getComputedStyle(document.querySelector(sel + ' .mhs-seg-scoped'));
      const u = getComputedStyle(document.querySelector(sel + ' .mhs-seg-unscoped'));
      const sw = getComputedStyle(document.querySelector(sel + ' .mhs-swatch-unscoped'));
      return Object.assign(out, { scoped: s.backgroundColor, unscopedImage: u.backgroundImage, swatchImage: sw.backgroundImage });
    }, SEL);
    assert.equal(col.scoped, col.success, 'with a scope: --success');
    assert.ok(col.unscopedImage.includes(col.warning) && /repeating-linear-gradient/.test(col.unscopedImage),
      'without a scope: --warning, striped: ' + JSON.stringify(col));
    assert.equal(col.swatchImage, col.unscopedImage, 'the legend shows the same');
    assert.notEqual(col.success, col.warning);
  });

  await step(label + ': fits the screen, 44 px buttons on a phone, numbers and bars within two screens', async () => {
    const m = await page.evaluate((sel) => {
      const box = document.querySelector(sel);
      const bars = box.querySelectorAll('.mhs-bar-row');
      const r = (e) => e.getBoundingClientRect();
      return {
        sw: document.documentElement.scrollWidth,
        right: Math.max.apply(null, Array.from(box.querySelectorAll('*')).map((e) => r(e).right)),
        btns: Array.from(box.querySelectorAll('.req-an-switch-btn, .mhs-fold > summary')).map((b) => [b.textContent, Math.round(r(b).width), Math.round(r(b).height)]),
        barsBottom: Math.round(r(bars[bars.length - 1]).bottom + scrollY),
        headlinesBottom: Math.round(r(box.querySelector('.mhs-headlines')).bottom + scrollY),
      };
    }, SEL);
    assert.ok(m.sw <= width + 1, 'page scrollWidth ' + m.sw + ' > ' + width);
    assert.ok(m.right <= width + 1, 'something sticks out on the right: ' + m.right);
    if (touch) {
      const small = m.btns.filter((b) => b[1] < 44 || b[2] < 44);
      assert.deepEqual(small, [], 'buttons under 44 px');
      assert.ok(m.barsBottom <= 2 * height, 'the bars end at ' + m.barsBottom + ' px, more than two screens of ' + height);
    }
    console.log('    ' + label + ': headlines end at ' + m.headlinesBottom + ' px, bars at ' + m.barsBottom + ' px (screen ' + height + ')');
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.evaluate((sel) => window.scrollTo(0, document.querySelector(sel).getBoundingClientRect().top + scrollY - (innerWidth < 500 ? 60 : 70)), SEL);
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(SHOTS, '1764-' + label.replace(/\W+/g, '-') + '.png'), fullPage: false });
    }
  });

  if (touch) {
    await step(label + ': with a narrow font forced, every button in the two rows is still 44x44 px and nothing scrolls sideways', async () => {
      await page.addStyleTag({ content: NARROW_CSS });
      const m = await page.evaluate((sel) => {
        const r = (e) => e.getBoundingClientRect();
        const all = Array.from(document.querySelectorAll(sel + ' .mhs-controls .req-an-switch-btn'));
        return {
          sw: document.documentElement.scrollWidth,
          narrow: getComputedStyle(all[0]).letterSpacing,
          btns: all.map((b) => [b.textContent, Math.round(r(b).width * 100) / 100, Math.round(r(b).height * 100) / 100]),
          rows: Array.from(document.querySelectorAll(sel + ' .mhs-controls .req-an-switch')).map((g) => Math.round(r(g).right)),
        };
      }, SEL);
      assert.equal(m.narrow, '-1px', 'the narrow font is applied');
      assert.equal(m.btns.length, 6);
      assert.deepEqual(m.btns.filter((b) => b[1] < 44 || b[2] < 44), [], 'buttons under 44 px: ' + JSON.stringify(m.btns));
      assert.ok(m.sw <= width + 1, 'page scrollWidth ' + m.sw + ' > ' + width);
      assert.ok(m.rows.every((x) => x <= width), 'a button row sticks out: ' + JSON.stringify(m.rows));
      await page.evaluate(() => { const s = document.querySelectorAll('style'); s[s.length - 1].remove(); });
    });
  }

  await step(label + ': ' + (touch ? 'taps' : 'clicks') + ' on Channel and 30 days: the address, aria-pressed, channel coverage', async () => {
    const choose = async (text) => {
      const sel = SEL + ' .req-an-switch-btn[data-mhs-focus$=":' + text + '"]';
      if (touch) await tap(sel); else await page.click(sel);
    };
    await choose('channel');
    await page.waitForFunction(() => location.hash.includes('htype=channel'), null, { timeout: 5000 });
    assert.deepEqual(await pressed(page), ['Channel', '7 days']);
    assert.deepEqual(await texts(page, '.mhs-msgs'), ['4,000 messages in 7 days'], 'channel messages are fully held for 7 days');
    assert.deepEqual(await texts(page, '.mhs-hl-coverage'), [], 'no note by the numbers');
    await choose('30d');
    await page.waitForFunction(() => location.hash.includes('hwin=30d'), null, { timeout: 5000 });
    const hp = await hashParams(page);
    assert.deepEqual([hp.tab, hp.sub, hp.htype, hp.hwin], ['scopes', 'hygiene', 'channel', '30d']);
    assert.deepEqual(await pressed(page), ['Channel', '30 days']);
    assert.deepEqual(await texts(page, '.mhs-msgs'), ['5,000 messages in 30 days']);
    assert.deepEqual(await texts(page, '.mhs-hl-coverage'), ['only 14.4 days of data', 'only 14.4 days of data']);
    assert.deepEqual(await texts(page, '.mhs-bar-right'), ['50.0% of them without a scope', '50.0% of them without a scope', '']);
    assert.deepEqual(await texts(page, '.mhs-hl-compare-item'), ['24 h: 20.0%', '7 days: 20.0%', '24 h: 37.0%', '7 days: 30.0%']);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= width + 1, 'page scrollWidth ' + sw + ' > ' + width);
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function checkRefresh(browser) {
  const newer = clone(FIXED);
  newer.windows[0].direct = counts({ total: 600, oneByte: 300, both: 100, twoByte: 300, twoByteNoScope: 60, noScope: 160 });
  const { ctx, page, errors, served } = await fixedPage(browser, { viewport: { width: 1280, height: 800 } }, 'light', [FIXED, newer]);
  await page.clock.install();
  await page.goto(BASE + HASH + '&htype=direct&hwin=24h', { waitUntil: 'domcontentloaded' });
  await waitForView(page);
  await step('1280x800: the 60 s refresh keeps the choice, the open fold and the keyboard focus', async () => {
    assert.deepEqual(await pressed(page), ['Direct', '24 h']);
    assert.deepEqual(await texts(page, '.mhs-msgs'), ['500 messages in 24 h']);
    await page.click(SEL + ' .mhs-fold[data-key="all-numbers"] > summary');
    await page.focus(SEL + ' .req-an-switch-btn[data-mhs-focus="Period:24h"]');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-mhs-focus')), 'Period:7d', 'keyboard focus on 7 days');
    const before = served.n;
    await page.clock.runFor(61000);
    await page.waitForFunction((sel) => document.querySelector(sel + ' .mhs-msgs').textContent === '600 messages in 24 h', SEL, { timeout: 15000 });
    assert.ok(served.n > before, 'the refresh fetched again');
    assert.deepEqual(await pressed(page), ['Direct', '24 h']);
    assert.deepEqual(await page.$$eval(SEL + ' .mhs-fold', (els) => els.map((e) => e.open)), [true, false]);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-mhs-focus')), 'Period:7d', 'the focus survives the refresh');
    const hp = await hashParams(page);
    assert.deepEqual([hp.htype, hp.hwin], ['direct', '24h']);
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function checkBadValueAndKeyboard(browser) {
  const { ctx, page, errors } = await fixedPage(browser, { viewport: { width: 1280, height: 800 } }, 'dark', [FIXED]);
  await page.goto(BASE + HASH + '&htype=everything&hwin=1h', { waitUntil: 'domcontentloaded' });
  await waitForView(page);
  await step('a bad value falls back to All and 7 days and leaves the address; Space chooses and keeps the focus', async () => {
    assert.deepEqual(await pressed(page), ['All', '7 days']);
    await page.waitForFunction(() => !/[?&](htype|hwin)=/.test(location.hash), null, { timeout: 5000 });
    const hp = await hashParams(page);
    assert.deepEqual([hp.tab, hp.sub], ['scopes', 'hygiene'], 'the other keys stay');
    await page.focus(SEL + ' .req-an-switch-btn[data-mhs-focus="Message type:direct"]');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => location.hash.includes('htype=direct'), null, { timeout: 5000 });
    assert.deepEqual(await pressed(page), ['Direct', '7 days']);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-mhs-focus')), 'Message type:direct');
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

// #1764 review F5: the answer comes after another Scopes view was chosen.
// The Hygiene panel is hidden but still on the page; the late answer must
// not write to the address (here: it must not take out the bad htype=).
async function checkLateAnswer(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let release;
  const gate = new Promise((r) => { release = r; });
  const asked = { n: 0, done: 0 };
  await ctx.route((url) => url.pathname === API, async (route) => {
    asked.n++;
    await gate;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FIXED) });
    asked.done++;
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const writes = [];
  await page.exposeFunction('__mhsWrite', (h) => writes.push(h));
  await page.addInitScript(() => {
    const orig = history.replaceState.bind(history);
    history.replaceState = function (s, t, u) { if (u && /[?&]h(type|win)=/.test(String(location.hash)) !== /[?&]h(type|win)=/.test(String(u))) window.__mhsWrite(String(u)); return orig(s, t, u); };
  });
  await page.goto(BASE + HASH + '&htype=bogus', { waitUntil: 'domcontentloaded' });
  await step('1280x800: an answer that comes after another Scopes view was chosen writes nothing to the address', async () => {
    await page.waitForFunction(() => document.querySelector('#scopesSubtabs [data-subtab="overview"]'), null, { timeout: 30000 });
    const until = Date.now() + 15000;
    while (!asked.n && Date.now() < until) await page.waitForTimeout(50);
    assert.ok(asked.n > 0, 'the Hygiene view asked for its counts');
    await page.click('#scopesSubtabs [data-subtab="overview"]');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('scopes-panel-hygiene')).display === 'none', null, { timeout: 5000 });
    release();
    await page.waitForSelector(SEL + ' .mhs-bars', { state: 'attached', timeout: 15000 });
    await page.waitForTimeout(200);
    assert.match(await page.evaluate(() => location.hash), /[?&]htype=bogus/, 'the late answer left the address alone');
    assert.deepEqual(writes, [], 'no replaceState touched htype or hwin');
    // Back on Hygiene, the shown view takes the bad value out as usual.
    await page.click('#scopesSubtabs [data-subtab="hygiene"]');
    await page.waitForFunction(() => !/[?&]htype=/.test(location.hash), null, { timeout: 15000 });
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function checkError(browser) {
  const failedRefresh = Object.assign(clone(FIXED), { lastError: 'database is locked', refreshing: true });
  const { ctx, page, errors } = await fixedPage(browser, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true }, 'light', [failedRefresh]);
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await waitForView(page);
  await step('375x560: a failed refresh is said under the bars, before the folds', async () => {
    const order = await page.$$eval(SEL + ' > *', (els) => els.map((e) => e.className));
    assert.ok(order.indexOf('mhs-error') > order.indexOf('mhs-bars') && order.indexOf('mhs-error') < order.indexOf('mhs-fold'), order.join(' '));
    assert.deepEqual(await texts(page, '.mhs-error'), ['The last refresh failed, so this is the previous result: database is locked']);
    assert.ok(await page.locator(SEL + ' .mhs-error').isVisible());
    assert.match(await page.locator(SEL + ' .mhs-notes').textContent(), /refreshing/);
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function checkReal(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(SEL + ' .mhs-bars, ' + SEL + ' .mhs-building', { timeout: 30000 });
  await step('real server: the default view (All, 7 days) equals the API', async () => {
    const api = await page.evaluate(async (u) => (await fetch(u)).json(), API);
    if (api.building) { assert.match(await page.locator(SEL).innerText(), /Counting messages/); return; }
    const w = api.windows.find((x) => x.window === '7d').all;
    const share = (n, t) => (t ? (n / t * 100).toFixed(1) + '%' : '—');
    assert.deepEqual(await texts(page, '.mhs-hl-value'), [share(w.oneByte, w.total), share(w.noScope, w.total)]);
    assert.equal((await texts(page, '.mhs-msgs'))[0].split(' · ')[0], w.total.toLocaleString('en-US') + ' messages in 7 days');
    const left = await texts(page, '.mhs-bar-left');
    assert.equal(left[1], w.twoByte ? '2-byte · ' + share(w.twoByte, w.total) + ' of messages' : '2-byte · no messages');
    assert.deepEqual(errors, []);
  });
  await ctx.close();
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  try {
    for (const theme of ['light', 'dark']) {
      await checkLayout(browser, '375x560 ' + theme, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, theme);
      await checkLayout(browser, '1280x800 ' + theme, { viewport: { width: 1280, height: 800 } }, theme);
    }
    await checkLayout(browser, '360x640 light', { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, 'light');
    await checkRefresh(browser);
    await checkBadValueAndKeyboard(browser);
    await checkLateAnswer(browser);
    await checkError(browser);
    await checkReal(browser);
  } finally {
    await browser.close();
  }
  console.log('\n#1764 hygiene view E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
