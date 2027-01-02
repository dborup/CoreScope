#!/usr/bin/env node
/**
 * E2E (#2113, review F2): the page says how old a hop-depth figure is.
 *
 * 24h and 7d hop depth come from a pass the server keeps up to 30 min
 * (cmd/server/hop_depth.go); its answer carries generatedAt. 1h is counted on
 * the request and carries none.
 *
 * Asserts, at 1280x800 and at 375x560 with touch (real taps), from a cold
 * start at Analytics:
 *   1. Scopes > Hop Depth: 24h and 7d end the intro with "Updated HH:MM."
 *      (the time of the answer's generatedAt, in the viewer's timestamp
 *      settings); 1h shows no such line;
 *   2. Foreign Traffic: "Min, Median and Max Hops updated HH:MM." above the
 *      relay table, from the 24h answer;
 *   3. no sideways scroll and no page error.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2113-hop-depth-updated-e2e.js
 * (a server on the fixture prepared by scripts/prepare-e2e-fixture.sh).
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const press = async (page, phone, sel) => { const loc = page.locator(sel).first(); if (phone) await loc.tap(); else await loc.click(); };

// Every hop-depth answer the page got, by window, the latest kept. The page
// answers a window it asked for within 30 s from its own cache, without a
// request, so a step reads the answer it drew from here.
function recordAnswers(page) {
  const answers = {};
  page.on('response', (r) => {
    const m = /\/api\/analytics\/hop-depth\?window=(\w+)/.exec(r.url());
    if (m && r.ok()) r.json().then((j) => { answers[m[1]] = j; }).catch(() => {});
  });
  return async (w) => {
    const deadline = Date.now() + 15000;
    while (!answers[w]) {
      if (Date.now() > deadline) throw new Error('the page got no ' + w + ' hop-depth answer');
      await new Promise((r) => setTimeout(r, 50));
    }
    return answers[w];
  };
}

// Picks window w and waits until the section shows it.
async function pickWindow(page, phone, w) {
  await press(page, phone, '#scopes-panel-hopdepth [data-win="' + w + '"]');
  await page.waitForFunction((win) => {
    const b = document.querySelector('#scopes-panel-hopdepth [data-win].active');
    return b && b.dataset.win === win && document.querySelector('#scopes-hop-depth h4');
  }, w);
  // The section redraws after the answer; give it two frames.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

const updatedLine = (page) => page.evaluate(() => {
  const s = document.querySelector('#scopes-hop-depth .hop-depth-updated');
  return s && s.offsetParent !== null ? s.textContent : null;
});

// The text the page should show for an answer's generatedAt.
const expectedTime = (page, generatedAt) => page.evaluate((g) => window._analyticsHopDepthUpdatedAt({ generatedAt: g }), generatedAt);

async function checks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const answerOf = recordAnswers(page);
  try {
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tab-btn[data-tab="scopes"]');

    await step(label + ': Hop Depth says "Updated HH:MM." for 24h and 7d, nothing for 1h', async () => {
      await press(page, phone, '.tab-btn[data-tab="scopes"]');
      await page.waitForSelector('#scopesSubtabs [data-subtab="hopdepth"]');
      await press(page, phone, '#scopesSubtabs [data-subtab="hopdepth"]');
      await page.waitForSelector('#scopes-panel-hopdepth [data-win="7d"]');
      for (const w of ['7d', '1h', '24h']) {
        await pickWindow(page, phone, w);
        const answer = await answerOf(w);
        if (w === '1h') {
          assert.equal(answer.generatedAt, undefined, '1h answer carries generatedAt');
          assert.equal(await updatedLine(page), null, '1h shows an Updated line');
          continue;
        }
        assert(answer.generatedAt, w + ' answer has no generatedAt');
        const t = await expectedTime(page, answer.generatedAt);
        assert.match(t, /\d\d:\d\d/, w + ': time ' + t);
        assert.equal(await updatedLine(page), 'Updated ' + t + '.', w + ' line');
      }
    });

    await step(label + ': Foreign Traffic says when its hop columns were counted', async () => {
      await press(page, phone, '.tab-btn[data-tab="foreign-traffic"]');
      await page.waitForSelector('#foreignTrafficRelays table');
      const t = await expectedTime(page, (await answerOf('24h')).generatedAt);
      const line = await page.evaluate(() => {
        const p = document.querySelector('#foreignTrafficRelays .hop-depth-updated');
        const table = document.querySelector('#foreignTrafficRelays table');
        return p && p.offsetParent !== null ? { text: p.textContent, above: !!(p.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING) } : null;
      });
      assert(line, 'no hop columns line');
      assert.equal(line.text, 'Min, Median and Max Hops updated ' + t + '.');
      assert.equal(line.above, true, 'the line is not above the table');
    });

    await step(label + ': no sideways scroll, no page error', async () => {
      const wide = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
      assert(wide <= 1, 'sideways scroll of ' + wide + ' px');
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #2113: how old the hop-depth figure is ===');
  try {
    await checks(browser, 'desktop 1280x800', DESKTOP);
    await checks(browser, 'phone 375x560', PHONE);
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
