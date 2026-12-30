#!/usr/bin/env node
/* #1968: Analytics › Overview says "of packets" and "of airtime".
 * Real server answers (fixture), real taps at 375x560 and mouse at 1280x800:
 * the Relay Airtime Share rows and legend, the Payload Type Mix note with
 * its link to the Airtime tab (a click/tap lands on that tab), the Airtime
 * tab's headings, no cut-off text and no sideways scroll at 375, 360 and 1280.
 * Defaults to localhost:3000 — NEVER prod. Run: BASE_URL=http://localhost:13581 node test-issue-1968-share-words-e2e.js */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
let passed = 0;

(async () => {
  const browser = await chromium.launch();
  async function check(name, [width, height, touch], run) {
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript(() => ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen')));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(15000);
    try { await run(page); assert.deepEqual(errors, []); passed++; console.log('  ✓ ' + name); }
    finally { await ctx.close(); }
  }
  async function open(page, hash) {
    await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.dumbbell-row, .air-an-part');
  }
  async function fits(page, sel) {
    const out = await page.evaluate(sel => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      cut: [...document.querySelectorAll(sel + ' *')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.width && !e.closest('.sr-only') && (r.right > innerWidth + 0.5 || r.left < -0.5 || (e.children.length === 0 && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible'));
      }).map(e => e.tagName + '.' + e.className).slice(0, 5),
    }), sel);
    assert(out.page === 0 && out.cut.length === 0, 'overflow ' + JSON.stringify(out));
  }
  async function overview(page) {
    const rows = await page.locator('.dumbbell-values').allInnerTexts();
    assert(rows.length > 0);
    rows.forEach(t => { assert(/\d+\.\d% of packets/.test(t) && /\d+\.\d% of airtime/.test(t), t); assert(!/\bcnt\b|\bair\b/.test(t), t); });
    const legend = await page.locator('.dumbbell-legend').innerText();
    assert(/of packets/.test(legend) && /of airtime/.test(legend) && !/count %|airtime %/.test(legend), legend);
    const mix = await page.locator('.payload-bar-value').allInnerTexts();
    mix.forEach(t => assert(/\(\d+\.\d% of packets\)/.test(t), t));
    const note = await page.locator('.payload-mix-note').innerText();
    assert(/Bars count packets/.test(note) && /more airtime/.test(note) && /Airtime tab/.test(note), note);
    await fits(page, '.dumbbell-chart');
    await fits(page, '.payload-bars');
    await fits(page, '.payload-mix-note');
  }

  for (const [w, h, touch] of [[1280, 800, false], [375, 560, true], [360, 640, true]]) {
    await check(`${w}x${h}: Overview words, note, link to the Airtime tab, no overflow`, [w, h, touch], async page => {
      let asked = null; // the page's own request, asked again below
      page.on('request', q => { if (q.url().includes('/api/analytics/relay-airtime-share')) asked = q.url(); });
      await open(page, '#/analytics');
      await overview(page);
      const link = page.locator('.payload-mix-note a');
      await link.scrollIntoViewIfNeeded();
      if (touch) await link.tap(); else await link.click();
      await page.waitForSelector('.air-an-part');
      assert(/tab=airtime/.test(page.url()), page.url());
      const heads = await page.locator('.air-an-what th[scope="col"]').allInnerTexts();
      // In the columns' order, and each legend word beside its own swatch.
      assert(heads.join('|') === 'Kind of packet|Share of airtime|Share of packets|Airtime per packet', heads.join('|'));
      const legend = await page.locator('.air-an-legend-item').evaluateAll(els => els.map(e =>
        (e.querySelector('.air-an-key-packets') ? 'packets swatch: ' : 'airtime swatch: ') + e.textContent));
      assert(legend.join('|') === 'airtime swatch: of airtime|packets swatch: of packets', legend.join('|'));
      // The figures stand under their own heading: Private messages (TXT_MSG alone) against the answer.
      const cell = await page.locator('.air-an-what tbody tr[data-group="private"]').evaluate(tr => [tr.querySelector('.air-an-value').textContent, tr.querySelectorAll('td.air-an-num')[0].textContent]);
      const api = await page.evaluate(u => fetch(u).then(r => r.json()), asked);
      const sum = k => api.rows.reduce((n, r) => n + r[k], 0);
      assert(Math.abs(sum('airtime_pct') - 100) < 1 && Math.abs(sum('count_pct') - 100) < 1, 'the answer adds up');
      const priv = api.rows.find(r => r.payload_type === 'TXT_MSG');
      assert(priv && Math.abs(priv.airtime_pct - priv.count_pct) > 0.5, 'fixture: TXT_MSG must have two different shares to tell the columns apart: ' + JSON.stringify(priv));
      const near = (t, v) => Math.abs(parseFloat(t) - v) < 0.06;
      assert(near(cell[0], priv.airtime_pct) && near(cell[1], priv.count_pct), JSON.stringify([cell, priv]));
      await fits(page, '.air-an-what');
    });
  }
  await browser.close();
  console.log(passed + ' passed');
})().catch(e => { console.error(e); process.exit(1); });
