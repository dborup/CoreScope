#!/usr/bin/env node
/* Coverage E2E for public/path-inspector.js (#1297 B5).
 *
 * test-path-inspector-e2e.js covers the map side pane and the Tools
 * landing (ported from @playwright/test in #189). This file uses the
 * plain chromium-launch pattern compatible with CI and exercises the
 * standalone tools page surface end-to-end:
 *
 *   - navigate to /#/tools/path-inspector
 *   - assert page chrome renders (input, submit btn, help text)
 *   - validation paths: empty input → error; mixed prefix lengths →
 *     error; non-hex input → error
 *   - valid prefixes (1-byte) → submit → API round-trip completes,
 *     URL gets ?prefixes=… appended, results table OR no-results
 *     state renders
 *   - two hops of the fixture that give a candidate: a click on a
 *     non-button cell opens its evidence row and a second closes it, and
 *     "Show on Map" goes to #/map
 *   - deep-link auto-fill: /#/tools/path-inspector?prefixes=2c
 *     auto-runs and renders the input value
 *
 * Target: lift public/path-inspector.js coverage >= 50% by exercising
 * init/parsePrefixes/validatePrefixes/submit/renderResults/showOnMap
 * branches.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-path-inspector-coverage-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (e) { failed++; console.error('  \u2717 ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function goPI(page, qs) {
  const url = BASE + '/#/tools/path-inspector' + (qs ? '?' + qs : '');
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.path-inspector-page', { timeout: 8000 });
}

// "7a,ea": the first two neighbouring hops in the server's packets that its
// inspector finds a candidate for; null when there is none.
async function candidatePrefixes() {
  const packets = (await (await fetch(BASE + '/api/packets?limit=1000')).json()).packets || [];
  const pairs = new Set();
  for (const p of packets) {
    let hops = [];
    try { hops = JSON.parse(p.path_json || '[]'); } catch (_) {}
    for (let i = 0; i + 1 < hops.length; i++) if (hops[i].length === hops[i + 1].length) pairs.add((hops[i] + ',' + hops[i + 1]).toLowerCase());
  }
  for (const pair of [...pairs].slice(0, 200)) {
    const r = await fetch(BASE + '/api/paths/inspect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: pair.split(',') }) });
    if (r.ok && ((await r.json()).candidates || []).length) return pair;
  }
  return null;
}

async function submitFound(page, prefixes) {
  await goPI(page);
  await page.fill('#path-inspector-input', prefixes);
  await page.click('#path-inspector-submit');
  await page.waitForSelector('.path-inspector-table', { timeout: 6000 });
}

(async () => {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (requireChromium) {
      console.error('test-path-inspector-coverage-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-path-inspector-coverage-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));

  console.log('\n=== path-inspector.js coverage E2E against ' + BASE + ' ===');

  // ── 1. Page chrome ──
  await step('page renders input, submit button, and help text', async () => {
    await goPI(page);
    const input = await page.$('#path-inspector-input');
    const btn = await page.$('#path-inspector-submit');
    assert(input, '#path-inspector-input missing');
    assert(btn, '#path-inspector-submit missing');
    const helpHasCode = await page.$('.help-text code');
    assert(helpHasCode, 'help-text <code> example missing');
  });

  // ── 2. Validation branches ──
  await step('empty input shows "Enter at least one prefix." error', async () => {
    await goPI(page);
    await page.click('#path-inspector-submit');
    const err = (await page.textContent('#path-inspector-error') || '').trim();
    assert(/at least one prefix/i.test(err), 'expected validation error, got: ' + err);
  });

  await step('non-hex input shows "Invalid hex" error', async () => {
    await goPI(page);
    await page.fill('#path-inspector-input', 'zz');
    await page.click('#path-inspector-submit');
    const err = (await page.textContent('#path-inspector-error') || '').trim();
    assert(/invalid hex/i.test(err), 'expected "Invalid hex" error, got: ' + err);
  });

  await step('odd-length prefix shows error', async () => {
    await goPI(page);
    await page.fill('#path-inspector-input', 'abc');
    await page.click('#path-inspector-submit');
    const err = (await page.textContent('#path-inspector-error') || '').trim();
    assert(/odd-length/i.test(err), 'expected odd-length error, got: ' + err);
  });

  await step('mixed prefix lengths show error', async () => {
    await goPI(page);
    await page.fill('#path-inspector-input', '2c,aabb');
    await page.click('#path-inspector-submit');
    const err = (await page.textContent('#path-inspector-error') || '').trim();
    assert(/mixed/i.test(err), 'expected mixed-length error, got: ' + err);
  });

  // ── 3. Enter-key submit path ──
  await step('Enter key in input triggers submit (URL gets ?prefixes=…)', async () => {
    await goPI(page);
    await page.fill('#path-inspector-input', '2c');
    await page.press('#path-inspector-input', 'Enter');
    // The history.replaceState appends ?prefixes=2c to the hash.
    await page.waitForFunction(() => location.hash.includes('prefixes='), { timeout: 4000 });
    const hash = await page.evaluate(() => location.hash);
    assert(hash.includes('prefixes=2c'), 'expected hash to contain prefixes=2c, got: ' + hash);
  });

  // ── 4. Submit produces a result (table or no-results) ──
  await step('valid 1-byte prefixes → results table OR no-results renders', async () => {
    await goPI(page);
    await page.fill('#path-inspector-input', '2c,a1');
    await page.click('#path-inspector-submit');
    await page.waitForFunction(() => {
      const r = document.getElementById('path-inspector-results');
      const e = document.getElementById('path-inspector-error');
      return (r && (r.querySelector('.path-inspector-table') || r.querySelector('.no-results'))) ||
             (e && e.textContent.trim().length > 0);
    }, { timeout: 8000 });
    // If error path, surface it so the test fails informatively.
    const err = (await page.textContent('#path-inspector-error') || '').trim();
    if (err) assert(false, 'unexpected error from valid input: ' + err);
  });

  // ── 5. Candidate interactions ──
  // Two hops the server finds candidates for, from its own packets.
  const found = await candidatePrefixes();
  await step('a row click opens its evidence and a second closes it (' + (found || 'no prefixes') + ')', async () => {
    assert(found, 'no two hops of the fixture give a candidate');
    await submitFound(page, found);
    const state = () => page.$$eval('.path-inspector-table tr.evidence-row', (rows) => rows.map((r) => r.getClientRects().length > 0));
    const before = await state();
    assert(before.length >= 1 && before.every((open) => !open), 'evidence rows closed at first: ' + JSON.stringify(before));
    // The # cell, not the Show on Map button.
    const cell = page.locator('.path-inspector-table tbody tr:not(.evidence-row) td:first-child').first();
    await cell.click();
    assert(JSON.stringify(await state()) === JSON.stringify(before.map((_, i) => i === 0)), 'only the first opens: ' + JSON.stringify(await state()));
    assert((await page.locator('.path-inspector-table tr.evidence-row').first().innerText()).trim(), 'the evidence is empty');
    await cell.click();
    assert((await state()).every((open) => !open), 'a second click closes it');
  });

  await step('"Show on Map" hands off to map page (hash → #/map)', async () => {
    assert(found, 'no two hops of the fixture give a candidate');
    await submitFound(page, found);
    await page.click('.path-inspector-table button[data-idx="0"]');
    await page.waitForFunction(() => location.hash.startsWith('#/map'), { timeout: 4000 });
  });

  // ── 6. Deep-link auto-fill ──
  await step('deep link ?prefixes=2c auto-fills the input', async () => {
    await goPI(page, 'prefixes=2c');
    const val = await page.inputValue('#path-inspector-input');
    assert(val === '2c', 'expected input prefilled with "2c", got: ' + val);
    // And auto-submit kicks off a request that produces results or no-results.
    await page.waitForFunction(() => {
      const r = document.getElementById('path-inspector-results');
      const e = document.getElementById('path-inspector-error');
      return (r && (r.querySelector('.path-inspector-table') || r.querySelector('.no-results'))) ||
             (e && e.textContent.trim().length > 0);
    }, { timeout: 8000 });
  });

  await browser.close();
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
