#!/usr/bin/env node
'use strict';

// #1686 — the error path of "Repeaters your traffic depends on" on the
// observer page, in a browser against a local server on the e2e fixture.
// The observer and its relays are the fixture's; only the relays answer is
// routed (dropped, 503 or a small answer).
//
// At 1280x800 (mouse) and 375x560 (touch, real taps):
//  1. A cold visit whose relays request is dropped before the observer
//     answers: one relays request (master asked twice), the message and
//     Retry; Retry loads the section.
//  2. 7 d answered 503 (Retry-After 1, so api() gives up after about 6 s):
//     the busy message and Retry with 7 d pressed; 24 h still works (its
//     answer is reused, no request); 7 d again asks again and loads.
//  3. Leaving the page while the relays request is open (answered later,
//     or dropped later) draws nothing on the next observer page, which
//     draws its own answer.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
// lutin-observer-1 (the #951 suite's observer) and a second fixture observer.
const A = '1F445B75F5EB65EEC244A17A1E8660812A2529727A2329DDA37C44684D8841EA';
const B = 'D5EF2ED77CEABCB22082F8794D5F9D89F2257E70533863E924DEBE6EBDDA312A';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// A small answer; packets marks which request it answers.
function answer(hours, packets) {
  return {
    anchor: { kind: 'observer', id: A },
    window: { hours, since: new Date(Date.now() - hours * 3600e3).toISOString(), max_hours: 168 },
    totals: { packets, observations: packets, flood_observations: packets, direct_observations: 0, direct_packets: 0, zero_hop_packets: 0,
      hops: packets * 2, unresolved_hops: 0, one_byte_packets: 0, withheld_hops: 0, withheld_dependency: false, truncated: false },
    rules: { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 },
    nodes: [], edges: [],
  };
}

const MOBILE = { name: '375x560', viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true };
const DESKTOP = { name: '1280x800', viewport: { width: 1280, height: 800 } };

// press: a real tap on a phone (the point must be on screen and not covered),
// a mouse click on the desktop.
async function press(page, v, sel) {
  const el = page.locator(sel).first();
  await el.waitFor({ state: 'visible', timeout: 15000 });
  if (!v.hasTouch) return el.click();
  const r = await el.evaluate((e) => {
    e.scrollIntoView({ block: 'center', inline: 'nearest' });
    const q = e.getBoundingClientRect();
    const x = q.left + q.width / 2, y = q.top + q.height / 2;
    const t = document.elementFromPoint(x, y);
    return { x, y, left: q.left, right: q.right, top: q.top, bottom: q.bottom, h: q.height, hit: t === e || e.contains(t) ? '' : (t ? t.tagName + '.' + String(t.className) : 'nothing') };
  });
  assert(r.left >= 0 && r.right <= v.viewport.width + 1 && r.top >= 0 && r.bottom <= v.viewport.height + 1, sel + ' off screen ' + JSON.stringify(r));
  assert(!r.hit, sel + ' covered by ' + r.hit);
  assert(r.h >= 44, sel + ' is ' + r.h + ' px tall');
  await page.touchscreen.tap(r.x, r.y);
}

async function errorState(page) {
  await page.waitForSelector('[data-testid="obs-relays-error"]', { timeout: 20000 });
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="obs-relays-error"]');
    const retry = root.querySelector('[data-testid="obs-relays-retry"]');
    return {
      text: root.textContent,
      retry: !!retry && retry.getClientRects().length > 0,
      pressed: [...root.querySelectorAll('.obs-relays-win')].map(b => b.textContent + ':' + b.getAttribute('aria-pressed')),
      pageWidth: document.documentElement.scrollWidth,
    };
  });
}
async function shown(page, hours) {
  await page.waitForSelector('[data-testid="obs-relays"][data-hours="' + hours + '"]', { timeout: 20000 });
  return page.evaluate(() => document.querySelector('[data-testid="obs-relays"] .obs-relays-summary').textContent);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  console.log('\n=== #1686 observer relays error path (E2E) ===');

  for (const v of [DESKTOP, MOBILE]) {
    await step(v.name + ' a dropped first request is asked once; Retry loads; 503 on 7 d; 24 h / 7 d work after the error', async () => {
      const ctx = await browser.newContext(v);
      const page = await ctx.newPage();
      const asked = []; // every relays fetch, by hours
      let mode = { 24: 'drop', 168: 'ok' };
      await page.route('**/api/observers/*/relays*', (route) => {
        const h = Number(new URL(route.request().url()).searchParams.get('hours'));
        asked.push(h);
        if (mode[h] === 'drop') return route.abort('internetdisconnected');
        if (mode[h] === '503') return route.fulfill({ status: 503, contentType: 'application/json', headers: { 'Retry-After': '1' }, body: '{"error":"busy"}' });
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(h, h === 24 ? 2424 : 1680)) });
      });
      // The observer answers after the relays failure, as on a busy server.
      await page.route(new RegExp('/api/observers/' + A + '$'), async (route) => {
        await new Promise(r => setTimeout(r, 1000));
        route.continue();
      });
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
      let e = await errorState(page);
      assert.ok(/Relays unavailable: no usable answer/.test(e.text), e.text);
      assert.ok(e.retry, 'Retry is shown');
      assert.deepEqual(e.pressed, ['24 h:true', '7 d:false']);
      assert.ok(e.pageWidth <= v.viewport.width, 'the page fits: ' + e.pageWidth);
      await page.waitForTimeout(500); // a second request would be out by now
      assert.deepEqual(asked, [24], 'one relays request for the first load');

      mode[24] = 'ok';
      await press(page, v, '[data-testid="obs-relays-retry"]');
      assert.equal(await shown(page, 24), 'Last 24 h · 2,424 packets');
      assert.deepEqual(asked, [24, 24], 'Retry asks once');

      mode[168] = '503';
      await press(page, v, '.obs-relays-win[data-hours="168"]');
      e = await errorState(page);
      assert.ok(/Relays unavailable: the server is busy \(503\)/.test(e.text), e.text);
      assert.ok(e.retry, 'Retry is shown');
      assert.deepEqual(e.pressed, ['24 h:false', '7 d:true']);
      assert.ok(e.pageWidth <= v.viewport.width, 'the page fits: ' + e.pageWidth);
      const after503 = asked.length;
      assert.ok(asked.slice(2).every(h => h === 168), 'the 503 retries ask 7 d only: ' + asked);

      await press(page, v, '.obs-relays-win[data-hours="24"]');
      assert.equal(await shown(page, 24), 'Last 24 h · 2,424 packets');
      assert.equal(asked.length, after503, '24 h is answered already: no request');
      assert.match(await page.evaluate(() => location.hash), new RegExp('^#/observers/' + A + '\\?section=relays$'));

      mode[168] = 'ok';
      await press(page, v, '.obs-relays-win[data-hours="168"]');
      assert.equal(await shown(page, 168), 'Last 7 d · 1,680 packets');
      assert.deepEqual(asked.slice(after503), [168], '7 d failed last time: asked once more');
      await ctx.close();
    });
  }

  for (const outcome of ['answered', 'dropped']) {
    await step('1280x800 leaving the page while relays are open (' + outcome + ' later) draws nothing on the next page', async () => {
      const ctx = await browser.newContext(DESKTOP);
      const page = await ctx.newPage();
      let releaseA, releaseB;
      const heldA = new Promise(r => { releaseA = r; });
      const heldB = new Promise(r => { releaseB = r; });
      const asked = [];
      await page.route('**/api/observers/*/relays*', async (route) => {
        const forA = route.request().url().includes('/observers/' + A + '/');
        asked.push(forA ? 'A' : 'B');
        if (forA) {
          await heldA;
          if (outcome === 'dropped') return route.abort('internetdisconnected');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(24, 1111)) });
        }
        await heldB;
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(24, 2222)) });
      });
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#obsRelaysRegion');
      assert.deepEqual(asked, ['A']);
      await page.evaluate((b) => { location.hash = '#/observers/' + b; }, B);
      await page.waitForFunction((b) => document.querySelector('#obsRelaysRegion') && (document.querySelector('#obsTitle') || {}).textContent !== 'Observer Detail'
        && location.hash === '#/observers/' + b, B, { timeout: 20000 });
      releaseA(); // the old page's answer lands while the next page waits for its own
      await page.waitForTimeout(800);
      const region = () => page.evaluate(() => ({
        hash: location.hash,
        error: !!document.querySelector('[data-testid="obs-relays-error"]'),
        sections: document.querySelectorAll('[data-testid="obs-relays"]').length,
        summary: (document.querySelector('[data-testid="obs-relays"] .obs-relays-summary') || {}).textContent || null,
      }));
      assert.deepEqual(await region(), { hash: '#/observers/' + B, error: false, sections: 0, summary: null }, 'the old answer drew nothing');
      releaseB();
      assert.equal(await shown(page, 24), 'Last 24 h · 2,222 packets', 'the next page draws its own answer');
      await page.waitForTimeout(300);
      assert.deepEqual(await region(), { hash: '#/observers/' + B, error: false, sections: 1, summary: 'Last 24 h · 2,222 packets' });
      assert.deepEqual(asked, ['A', 'B'], 'no request after the old one settled');
      await ctx.close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
