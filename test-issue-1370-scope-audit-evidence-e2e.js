#!/usr/bin/env node
/**
 * E2E (#1370): the Declarations view of Scope Audit shows "not enough data"
 * as its own neutral state, apart from "not observed".
 *
 * Runs against BASE_URL (a local server; never prod). /api/scope-audit is
 * answered in the browser with a fixed response in the server's shape, so the
 * states are deterministic; everything else is the real server.
 *
 * At 1280x800 and at 375x560 (touch), light and dark theme:
 *   1. The neutral chip reads "fyn · not enough data", has the
 *      scope-audit-insufficient class, a plain-words tooltip, a dashed border
 *      in the theme's --text-muted and italic text; the "not observed" chip
 *      stays a solid caution chip with its own tooltip.
 *   2. The thin row reads "Too little forwarding evidence"; one unscoped packet
 *      reads as below the 2-packet minimum, and no contradiction is shown.
 *   3. The summary counts the rows with scopes lacking data.
 *   4. At 375x560 the chip can be scrolled into view inside the table and the
 *      page itself does not scroll sideways. No page errors.
 *
 * Optional SCREENSHOT_DIR writes one screenshot per viewport and theme.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=scopes&sub=audit&swin=24h';
const PK = 'e1370' + '0'.repeat(59);
const AUDIT = {
  window: '24h', generatedAt: new Date().toISOString(), since: new Date(Date.now() - 864e5).toISOString(),
  minEvidenceTransmissions: 2, ambiguousHops: 0,
  summary: { total: 2, notObserved: 1, insufficientEvidence: 2, undeclaredObserved: 0, wildcardContradiction: 0, incomplete: 1, staleDeclarations: 0 },
  rows: [
    { publicKey: PK, name: 'E2E busy 1370', role: 'repeater', configuredScope: 'dk,eu,fyn', configuredScopeAt: new Date().toISOString(),
      declaredScopes: ['dk', 'eu', 'fyn'], allowsUnscoped: false, declarationAgeSeconds: 120, staleDeclaration: false,
      observedScopes: [{ name: 'dk', count: 6 }], unscopedObserved: 1, unknownScopeObserved: 0, ambiguousHops: 0, forwarded: 7,
      notObserved: ['eu'], insufficientEvidence: ['fyn'], undeclaredObserved: [], wildcardContradiction: false, incompleteEvidence: false, status: 'findings' },
    { publicKey: 'e1371' + '0'.repeat(59), name: 'E2E thin 1370', role: 'repeater', configuredScope: 'dk', configuredScopeAt: new Date().toISOString(),
      declaredScopes: ['dk'], allowsUnscoped: false, declarationAgeSeconds: 120, staleDeclaration: false,
      observedScopes: [], unscopedObserved: 0, unknownScopeObserved: 0, ambiguousHops: 0, forwarded: 1,
      notObserved: [], insufficientEvidence: ['dk'], undeclaredObserved: [], wildcardContradiction: false, incompleteEvidence: true, status: 'insufficient-evidence' },
  ],
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function check(browser, label, ctxOpts, theme) {
  const ctx = await browser.newContext(ctxOpts);
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, theme);
  await ctx.route((url) => url.pathname === '/api/scope-audit', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(AUDIT) }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const m = document.getElementById('scope-audit-message');
    return m && m.dataset.loaded && document.querySelectorAll('#scope-audit-rows tr').length === 2;
  }, null, { timeout: 20000 });
  const width = ctxOpts.viewport.width;

  await step(label + ': neutral chip is its own state in text, tooltip and style', async () => {
    const chip = page.locator('#scope-audit-rows [data-scope-state="insufficient"]', { hasText: 'fyn' });
    await chip.scrollIntoViewIfNeeded();
    assert.ok(await chip.isVisible(), 'chip visible');
    const info = await chip.evaluate((el) => {
      const cs = getComputedStyle(el);
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-muted)';
      document.body.appendChild(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      return { text: el.textContent, cls: el.className, title: el.title, border: cs.borderTopStyle, borderColor: cs.borderTopColor, color: cs.color, font: cs.fontStyle, muted };
    });
    assert.equal(info.text, 'fyn · not enough data');
    assert.match(info.cls, /scope-audit-insufficient/);
    assert.doesNotMatch(info.cls, /scope-audit-caution/);
    assert.match(info.title, /Not enough traffic to tell/);
    assert.match(info.title, /Neither a finding nor a confirmation/);
    assert.equal(info.border, 'dashed');
    assert.equal(info.font, 'italic');
    assert.equal(info.color, info.muted, 'text in --text-muted');
    assert.equal(info.borderColor, info.muted, 'border in --text-muted');
    const eu = page.locator('#scope-audit-rows [data-scope-state="not-observed"]', { hasText: 'eu' });
    const euInfo = await eu.evaluate((el) => ({ text: el.textContent, cls: el.className, title: el.title, border: getComputedStyle(el).borderTopStyle }));
    assert.equal(euInfo.text, 'eu · not observed');
    assert.match(euInfo.cls, /scope-audit-caution/);
    assert.equal(euInfo.border, 'solid');
    assert.match(euInfo.title, /not a confirmed configuration fault/);
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await chip.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, '1370-' + label.replace(/\W+/g, '-') + '.png') });
    }
  });

  await step(label + ': thin row, one unscoped packet, summary', async () => {
    const text = await page.locator('#scope-audit-rows').innerText();
    assert.match(text, /Too little forwarding evidence/);
    assert.match(text, /Fewer than 2 different packets credited to this repeater/);
    assert.match(text, /1 unscoped packet: below the 2-packet minimum, not a finding/);
    assert.doesNotMatch(text, /Unscoped forwarding without declared \*/);
    assert.match(await page.locator('#scope-audit-summary').innerText(), /2 with scopes lacking data/);
    assert.match(await page.locator('#scope-audit-intro').innerText(), /at least two different packets support it/);
  });

  await step(label + ': no sideways page scroll, no page errors', async () => {
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(sw <= width + 1, 'page scrollWidth ' + sw + ' > ' + width);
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
      await check(browser, '1280x800 ' + theme, { viewport: { width: 1280, height: 800 } }, theme);
      await check(browser, '375x560 ' + theme, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, theme);
    }
  } finally {
    await browser.close();
  }
  console.log('\n#1370 scope audit evidence E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
