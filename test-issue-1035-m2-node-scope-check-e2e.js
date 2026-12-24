#!/usr/bin/env node
/**
 * E2E (#1035 M2): "Recommended scopes here (meshguide.dk)" on the full node
 * page, on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with
 * test-fixtures/seed-1035-scope-check-nodes.sql through the #1055 harness
 * (tests/e2e-1055-live.js; ports from E2E_PORT_BASE, default 13900). The
 * endpoint answers are the server's own (M1 engine); nothing is routed.
 *
 * Asserts:
 *   1. Desktop 1280x900, light and dark: an Odense repeater shows the card
 *      after exactly one /scope-check request (the page renders twice on a
 *      cold load; the module reuses the answer): the recommended chips (with
 *      dk-fyn-odense and the postal dk5000), its default dk as "the
 *      recommended default scope", the observer list (dk-kb "not a
 *      meshguide.dk scope", the * note), the https meshguide.dk link, no
 *      judging words; text colours come from the theme variables.
 *   2. An Aarhus repeater whose newest flood advert has a scope this
 *      instance cannot name (scope_name '', nodes.default_scope NULL, as the
 *      ingestor stores it): "cannot be decoded" once, with the advert's
 *      date; no postal scopes and the note why, "Not reported by an
 *      observer".
 *   3. A companion and a repeater without a position get no card and make
 *      no request; a repeater in Malmö asks and keeps the card hidden.
 *   4. ?section=node-scope-check (a cold deep link) scrolls the card into
 *      view once filled and shows the DAGI credit (review F3 on #1106).
 *   5. 375x560 with touch, light and dark: the card is inside the screen, no
 *      sideways scroll, chips wrap.
 *
 * Needs: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN; optional
 * CHROMIUM_PATH, E2E_PORT_BASE, E2E_FIXTURE_DB, SCREENSHOT_DIR.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1035-scope-check-nodes.sql';
const ODENSE = 'e1035f0100000000000000000000000000000000000000000000000000000001';
const AARHUS = 'e1035a0200000000000000000000000000000000000000000000000000000002';
const COMPANION = 'e1035c0300000000000000000000000000000000000000000000000000000003';
const NOPOS = 'e1035d0400000000000000000000000000000000000000000000000000000004';
const MALMO = 'e1035e0500000000000000000000000000000000000000000000000000000005';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function open(browser, base, opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: 1280, height: 900 } }, opts.ctx || {}));
  await ctx.addInitScript((theme) => { try { localStorage.setItem('meshcore-theme', theme); } catch (_) {} }, opts.theme || 'light');
  const page = await ctx.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => { if (/\/scope-check(\?|$)/.test(new URL(r.url()).pathname + '?')) requests.push(r.url()); });
  await page.goto(base + '/#/nodes/' + opts.pk + (opts.query || ''), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.node-full-card', { timeout: 15000 });
  return { ctx, page, errors, requests };
}

const cardShown = (page) => page.waitForSelector('#node-scope-check:not([hidden]) .scope-check', { timeout: 10000 });
const chips = (page, testid) => page.$$eval('[data-testid="' + testid + '"] .badge-scope', (els) => els.map((e) => e.textContent));
const text = (page, sel) => page.$eval(sel, (e) => e.textContent);
async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.$eval('#node-scope-check', (e) => e.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: path.join(SHOTS, '1035-m2-' + name + '.png') });
}

// The card's colours are the theme's variables, resolved in this theme.
async function themedColours(page) {
  return page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const probe = (v) => { const d = document.createElement('span'); d.style.color = 'var(' + v + ')'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
    return {
      note: getComputedStyle(document.querySelector('#node-scope-check p.scope-check-note')).color,
      muted: probe('--text-muted'),
      body: getComputedStyle(document.querySelector('#node-scope-check .scope-check')).color,
      text: probe('--text'),
      theme: document.documentElement.getAttribute('data-theme') || cs.colorScheme,
    };
  });
}

async function insideScreen(page, width) {
  return page.evaluate((w) => {
    const bad = [];
    document.querySelectorAll('#node-scope-check, #node-scope-check *').forEach((e) => {
      const r = e.getBoundingClientRect();
      if (r.width && (r.left < -0.5 || r.right > w + 0.5)) bad.push((e.className || e.tagName) + ' ' + Math.round(r.left) + '..' + Math.round(r.right));
    });
    return { bad, scrollWidth: document.documentElement.scrollWidth };
  }, width);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1035-m2-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEED);
    const BASE = server.base;
    console.log('\n#1035 M2 — recommended scopes on the node page (' + BASE + ')\n');
    const colours = {};

    for (const theme of ['light', 'dark']) {
      await step('desktop ' + theme + ': Odense repeater, recommendation next to what it has', async () => {
        const { ctx, page, errors, requests } = await open(browser, BASE, { pk: ODENSE, theme });
        await cardShown(page);
        // The node page renders twice on a cold load; the second mount
        // reuses the answer.
        await page.waitForFunction(() => document.querySelectorAll('#node-clock-skew').length === 1 && document.readyState === 'complete');
        await page.waitForTimeout(1500);
        assert.equal(requests.length, 1, 'one request per node view: ' + requests);
        await cardShown(page);
        const rec = await chips(page, 'scope-check-recommended');
        for (const s of ['dk', 'dk-fyn-odense', 'dk-fyn', 'dk5', 'dk5000']) assert.ok(rec.includes(s), s + ' in ' + rec);
        assert.match(await text(page, '#node-scope-check h4'), /Recommended scopes here\s*\(meshguide\.dk\)/i);
        assert.match(await text(page, '#node-scope-check .scope-check-lead'), /\(5000 Odense C\), meshguide\.dk recommends:/);
        assert.match(await text(page, '[data-testid="scope-check-default"]'), /^dk the recommended default scope \(newest flood advert, \d{4}-\d\d-\d\d\)$/);
        assert.deepEqual(await chips(page, 'scope-check-listed'), ['dk', 'dk-fyn']);
        assert.deepEqual(await chips(page, 'scope-check-unknown'), ['dk-kb']);
        const conf = await text(page, '[data-testid="scope-check-configured"]');
        assert.match(conf, /From an observer report, 2026-12-01\./);
        assert.match(conf, /The list also has \* \(unscoped floods\)\./);
        const link = await page.$eval('#node-scope-check a', (a) => ({ href: a.href, target: a.target, rel: a.rel }));
        assert.equal(link.href, 'https://meshguide.dk/#/defaults/region-scopes');
        assert.equal(link.target, '_blank');
        const all = (await text(page, '#node-scope-check')).replace('If the advertised position is wrong, so is this recommendation.', '');
        assert.ok(!/wrong|misconfigur|error|invalid|missing|lacks/i.test(all), 'judging words: ' + all);
        const c = await themedColours(page);
        assert.equal(c.note, c.muted, 'note colour is --text-muted');
        assert.equal(c.body, c.text, 'body colour is --text');
        colours[theme] = c.note;
        await shot(page, 'desktop-' + theme);
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }
    await step('light and dark resolve to different colours', async () => {
      assert.ok(colours.light && colours.dark && colours.light !== colours.dark, JSON.stringify(colours));
    });

    await step('Aarhus repeater: cannot be decoded, no postal scopes, no observer report', async () => {
      const { ctx, page, errors, requests } = await open(browser, BASE, { pk: AARHUS });
      await cardShown(page);
      assert.equal(requests.length, 1);
      const rec = await chips(page, 'scope-check-recommended');
      assert.ok(rec.includes('dk-aarhus') && rec.includes('dk'), rec.join());
      assert.ok(!rec.some((s) => /^dk\d/.test(s)), 'no postal scope in Jylland: ' + rec);
      assert.deepEqual(await chips(page, 'scope-check-default'), ['cannot be decoded']);
      const def = await text(page, '[data-testid="scope-check-default"]');
      assert.match(def, /^cannot be decoded the newest flood advert \(\d{4}-\d\d-\d\d\) was scoped with a region this instance has no name for$/, def);
      assert.match(await text(page, '#node-scope-check'), /meshguide\.dk has postal scopes only for Fyn and Sjælland/);
      assert.equal(await text(page, '[data-testid="scope-check-configured"]'), 'Not reported by an observer.');
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    for (const [name, pk, asks] of [['companion', COMPANION, 0], ['repeater without a position', NOPOS, 0], ['repeater in Malmö', MALMO, 1]]) {
      await step(name + ': no card', async () => {
        const { ctx, page, errors, requests } = await open(browser, BASE, { pk });
        await page.waitForSelector('#node-packets', { timeout: 10000 });
        if (asks) await page.waitForResponse((r) => /\/scope-check$/.test(r.url()), { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(1500);
        assert.equal(requests.length, asks, name + ' requests: ' + requests);
        const visible = await page.$('#node-scope-check:not([hidden])');
        assert.equal(visible, null, name + ' shows the card');
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }

    await step('?section=node-scope-check scrolls to the card once filled', async () => {
      const { ctx, page } = await open(browser, BASE, { pk: ODENSE, query: '?section=node-scope-check', ctx: { viewport: { width: 1280, height: 600 } } });
      await cardShown(page);
      await page.waitForFunction(() => {
        const r = document.getElementById('node-scope-check').getBoundingClientRect();
        return r.top >= -1 && r.top < window.innerHeight / 2;
      }, null, { timeout: 5000 });
      // The credit does not depend on the Nodes list having loaded the
      // DAGI config first.
      assert.match(await text(page, '#node-scope-check .dagi-credit'), /DAGI/);
      await ctx.close();
    });

    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': inside the screen, no sideways scroll', async () => {
        const { ctx, page, errors } = await open(browser, BASE, {
          pk: ODENSE, theme, ctx: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
        });
        await cardShown(page);
        await page.$eval('#node-scope-check', (e) => e.scrollIntoView({ block: 'start' }));
        const r = await insideScreen(page, 375);
        assert.deepEqual(r.bad, [], 'outside the screen');
        assert.equal(r.scrollWidth, 375, 'sideways scroll');
        const rows = await page.$$eval('[data-testid="scope-check-recommended"] .badge-scope', (els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().top))).size);
        assert.ok(rows >= 1);
        // One column on a phone: the label sits above its value.
        const stacked = await page.evaluate(() => {
          const dt = document.querySelector('.scope-check-have dt'), dd = document.querySelector('.scope-check-have dd');
          return dd.getBoundingClientRect().top >= dt.getBoundingClientRect().bottom - 1;
        });
        assert.ok(stacked, 'dt/dd stacked at 375px');
        await shot(page, 'phone-' + theme);
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
