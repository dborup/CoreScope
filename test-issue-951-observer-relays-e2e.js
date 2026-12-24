#!/usr/bin/env node
'use strict';

// #951 M1 — "Repeaters your traffic depends on" on the observer page.
//
// Against a local server on the (freshened) e2e fixture:
//  1. 1280x800, the real GET /api/observers/{id}/relays: a cold
//     #/observers/{id} shows the section below Direct Neighbors with one
//     relays request (hours=24), the packet count equal to the API's, the
//     server's verdict (no dependency on the fixture) worded as such,
//     unnamed 1-byte hops as "unknown (shared prefix)" and not as links.
//  2. 1280x800, a routed answer (dependency, withheld hops, hostile name,
//     14 carried rows): the dependency group with its plan wording, "3 hops
//     withheld" with the possible-dependency note, the hostile name kept as
//     text, "Show all 14"; a click on "7 d" asks hours=168, writes
//     ?relays=7d&section=relays without a history entry, and a reload keeps
//     7 d; ?section=relays scrolls the heading into view; a slow 7 d
//     answer that lands after a switch back to 24 h is dropped.
//  3. 375x560 with touch, light and dark, from a cold Home with real taps
//     (More, Observers, the row, the detail button, then "7 d"): every row,
//     the card and the page inside the screen, 44 px window buttons.
//  4. Review fixes: a failed 7 d request keeps the window buttons, offers
//     Retry and keeps the focus (1); a withheld dependency without a visible
//     one is worded without contradiction (3); ?section=neighbors scrolls
//     without waiting for a slow relays answer (5); "Show all" hands focus
//     to the first revealed row (8).
// Optional: SCREENSHOT_DIR=<dir> saves one screenshot per viewport/theme.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
// lutin-observer-1: the fixture observer with the most flood observations.
const A = '1F445B75F5EB65EEC244A17A1E8660812A2529727A2329DDA37C44684D8841EA';
const HOSTILE = '<img src=x onerror="window.__pwn951=1">';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
async function shot(page, name) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, name + '.png'), fullPage: false });
}

function key(p) { return (p + '0'.repeat(64)).slice(0, 64); }
function node(k, extra) {
  return Object.assign({ key: k, prefix: k.slice(0, 4).toUpperCase(), name: 'Relay ' + k.slice(0, 4), role: 'repeater', lat: 56.1, lon: 10.2,
    resolved: true, layer: 2, packets: 400, share: 0.5, sole_packets: 20, sole_share: 0.02, sender_areas: 4, dependency: false }, extra || {});
}
function routed(hours) {
  const nodes = [
    node(key('aa11'), { name: 'TwinOak Ebeltoft', dependency: true, share: 0.25, sole_share: 0.236, sole_packets: 760, sender_areas: 22, kommune: { code: '0706', name: 'Syddjurs' } }),
    node(key('aa12'), { name: HOSTILE, dependency: true, share: 0.24, sole_share: 0.23, sole_packets: 740, sender_areas: 25, kommune: { code: '0306', name: 'Odsherred' } }),
  ];
  for (let i = 0; i < 13; i++) nodes.push(node(key('b' + String(i).padStart(3, '0')), { name: 'Carrier ' + i + ' with a long station name that must not widen the phone', share: 0.83 - i * 0.05, sole_share: 0.12 - i * 0.008 }));
  nodes.push(node('?EF', { key: '?EF', prefix: 'EF', name: undefined, role: undefined, resolved: false, lat: null, lon: null, share: 0.14, sole_share: 0.01 }));
  return {
    anchor: { kind: 'observer', id: A, name: 'lutin-observer-1' },
    window: { hours, since: new Date(Date.now() - hours * 3600e3).toISOString(), max_hours: 168 },
    totals: { packets: 3214, observations: 9100, flood_observations: 8900, direct_observations: 200, direct_packets: 150, zero_hop_packets: 12,
      hops: 22000, unresolved_hops: 880, one_byte_packets: 418, withheld_hops: 3, withheld_dependency: true, truncated: false },
    rules: { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 },
    nodes, edges: [],
  };
}

async function section(page) {
  await page.waitForSelector('[data-testid="obs-relays"]', { timeout: 20000 });
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="obs-relays"]');
    const vis = (e) => !!e && e.getClientRects().length > 0;
    return {
      hours: root.getAttribute('data-hours'),
      summary: root.querySelector('.obs-relays-summary').textContent,
      text: root.textContent,
      deps: [...root.querySelectorAll('[data-testid="obs-relays-dep-row"]')].map(r => r.querySelector('.obs-relays-name').textContent),
      rows: [...root.querySelectorAll('[data-testid="obs-relays-row"]')].filter(vis).length,
      allRows: root.querySelectorAll('[data-testid="obs-relays-row"]').length,
      unknownLinks: [...root.querySelectorAll('.obs-relays-unknown')].filter(e => e.tagName === 'A').length,
      unknownOnlyWayIn: [...root.querySelectorAll('[data-testid="obs-relays-below-row"] .obs-relays-unknown, [data-testid="obs-relays-dep-row"] .obs-relays-unknown')].length,
      pressed: [...root.querySelectorAll('.obs-relays-win')].map(b => b.textContent + ':' + b.getAttribute('aria-pressed')),
      afterNeighbors: !!document.querySelector('#obsNeighborsRegion') &&
        (document.querySelector('#obsNeighborsRegion').compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    };
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const api = await (await fetch(BASE + '/api/observers/' + A + '/relays')).json();
  console.log('\n=== #951 M1 observer relays (E2E) ===');

  await step('1280x800 real answer: section, one request, counts and verdict from the API', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    page.on('request', r => { if (/\/relays\?/.test(r.url())) asked.push(new URL(r.url()).searchParams.get('hours')); });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    const s = await section(page);
    assert.deepEqual(asked, ['24']);
    assert.equal(s.hours, '24');
    assert.equal(s.summary, 'Last 24 h · ' + api.totals.packets.toLocaleString('en-US') + ' packets');
    assert.ok(s.afterNeighbors, 'below Direct Neighbors');
    assert.equal(s.deps.length, api.nodes.filter(n => n.dependency).length);
    if (!s.deps.length) assert.ok(s.text.includes('No repeater met the dependency rule'), s.text);
    assert.ok(s.text.includes('unknown (shared prefix)'), 'unnamed 1-byte hops are labelled');
    assert.equal(s.unknownLinks, 0, 'an unknown prefix is not a link');
    assert.equal(s.unknownOnlyWayIn, 0, 'an unnamed token never stands under "Only way in"');
    assert.ok(!/you will lose/i.test(s.text));
    assert.deepEqual(s.pressed, ['24 h:true', '7 d:false']);
    await page.locator('#obsRelaysHeading').scrollIntoViewIfNeeded();
    await shot(page, '951-1280-real');
    await ctx.close();
  });

  await step('1280x800 routed answer: dependency wording, withheld, hostile name, Show all, 7 d in the URL', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    await page.route('**/api/observers/*/relays*', (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      asked.push(h);
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(h)) });
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    let s = await section(page);
    assert.deepEqual(s.deps, ['TwinOak Ebeltoft', HOSTILE]);
    assert.ok(s.text.includes('In the last 24 h, 24% of packets came in only through TwinOak Ebeltoft. If it goes down, other routes may or may not take over.'), s.text);
    assert.ok(s.text.includes('Syddjurs · 22 sender areas behind it'));
    assert.ok(s.text.includes('3 hops withheld. At least one of them met the dependency rule.'), s.text);
    assert.ok(s.text.includes("150 direct packets don't show where they came from and are left out."));
    assert.ok(s.text.includes('We could name 96% of hops. 13% of packets used 1-byte hashes and are shown as unknown.'));
    assert.equal(await page.evaluate(() => window.__pwn951), undefined, 'hostile name ran');
    assert.equal(s.rows, 11, '10 carried rows and the unnamed one');
    await page.locator('[data-testid="obs-relays-more"]').click();
    s = await section(page);
    assert.equal(s.rows, 14);
    assert.equal(await page.evaluate(() => {
      const a = document.activeElement;
      return a && a.matches('[data-testid="obs-relays-carried"] > .obs-relays-row') ? [...a.parentNode.children].indexOf(a) : String(a && a.tagName);
    }), 10, 'Show all hands focus to the first revealed row');
    await page.locator('#obsRelaysHeading').scrollIntoViewIfNeeded();
    await shot(page, '951-1280-routed');

    const histLen = await page.evaluate(() => history.length);
    await page.locator('.obs-relays-win[data-hours="168"]').click();
    await page.waitForSelector('[data-testid="obs-relays"][data-hours="168"]');
    s = await section(page);
    assert.deepEqual(asked, [24, 168]);
    assert.deepEqual(s.pressed, ['24 h:false', '7 d:true']);
    assert.ok(s.summary.startsWith('Last 7 d'));
    const hash = await page.evaluate(() => location.hash);
    assert.match(hash, /^#\/observers\/[0-9A-F]+\?(.*&)?relays=7d(&|$)/);
    assert.match(hash, /section=relays/);
    assert.equal(await page.evaluate(() => history.length), histLen, 'no history entry');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-hours')), '168', 'focus stays on the window button');

    await page.reload({ waitUntil: 'domcontentloaded' });
    s = await section(page);
    assert.equal(s.hours, '168', 'a reload keeps 7 d');
    assert.equal(asked[asked.length - 1], 168);
    await page.waitForFunction(() => {
      const h = document.getElementById('obsRelaysHeading');
      const r = h && h.getBoundingClientRect();
      return r && r.top >= 0 && r.bottom <= innerHeight;
    }, null, { timeout: 10000 });
    await ctx.close();
  });

  await step('1280x800 a slow 7 d answer after a switch back to 24 h is dropped', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    let released;
    const slow = new Promise(r => { released = r; });
    await page.route('**/api/observers/*/relays*', async (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      if (h === 168) await slow;
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(h)) });
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    await section(page);
    await page.locator('.obs-relays-win[data-hours="168"]').click();
    await page.locator('.obs-relays-win[data-hours="24"]').click();
    await page.waitForFunction(() => !/relays=7d/.test(location.hash));
    released();
    await page.waitForTimeout(500);
    const s = await section(page);
    assert.equal(s.hours, '24', 'the late 7 d answer replaced the 24 h one');
    assert.deepEqual(s.pressed, ['24 h:true', '7 d:false']);
    await ctx.close();
  });

  await step('375x560 a failed 7 d request keeps the buttons, offers Retry and keeps the focus', async () => {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    let fail = true;
    const asked = [];
    await page.route('**/api/observers/*/relays*', (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      asked.push(h);
      if (h === 168 && fail) return route.fulfill({ status: 429, contentType: 'application/json', headers: { 'Retry-After': '1' }, body: '{"error":"busy"}' });
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(h)) });
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    await section(page);
    await page.locator('.obs-relays-win[data-hours="168"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="obs-relays-error"]', { timeout: 20000 });
    const e = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="obs-relays-error"]');
      const b = [...root.querySelectorAll('.obs-relays-win')];
      const retry = root.querySelector('[data-testid="obs-relays-retry"]');
      return { text: root.textContent, pressed: b.map(x => x.textContent + ':' + x.getAttribute('aria-pressed')),
        focus: document.activeElement && document.activeElement.getAttribute('data-hours'),
        retry: !!retry && retry.getClientRects().length > 0, retryH: retry ? retry.getBoundingClientRect().height : 0,
        right: root.getBoundingClientRect().right, pageWidth: document.documentElement.scrollWidth };
    });
    assert.ok(/Relays unavailable/.test(e.text), e.text);
    assert.deepEqual(e.pressed, ['24 h:false', '7 d:true']);
    assert.equal(e.focus, '168', 'focus stays on the pressed window button');
    assert.ok(e.retry && e.retryH >= 44, 'a 44 px Retry button: ' + JSON.stringify(e));
    assert.ok(e.right <= 375.5 && e.pageWidth <= 375, 'the error state fits the screen: ' + e.pageWidth);
    assert.ok(/busy \(429\)/.test(e.text) && !/API|\/observers\//.test(e.text), 'a message for the reader: ' + e.text);
    fail = false;
    await page.locator('[data-testid="obs-relays-retry"]').tap();
    await page.waitForSelector('[data-testid="obs-relays"][data-hours="168"]');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-hours')), '168', 'focus after Retry');
    assert.deepEqual(asked.filter(h => h === 168).length, 2, 'Retry asks again');
    // Back to 24 h from the error state works too.
    fail = true;
    await page.locator('.obs-relays-win[data-hours="24"]').tap();
    await page.waitForSelector('[data-testid="obs-relays"][data-hours="24"]');
    await ctx.close();
  });

  await step('375x560 a server that keeps under a day: 7 d is off, also after an error, and the focus stays in the section', async () => {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    let fail = false;
    await page.route('**/api/observers/*/relays*', (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      if (fail) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
      const r = routed(h);
      r.window.max_hours = 20;
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(r) });
    });
    const state = () => page.evaluate(() => ({
      buttons: [...document.querySelectorAll('.obs-relays-win')].map(b => b.textContent + ':' + b.getAttribute('aria-pressed') + ':' + b.disabled),
      focus: document.activeElement && document.activeElement.getAttribute('data-hours'), text: document.getElementById('obsRelaysRegion').textContent }));
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    await section(page);
    fail = true;
    // The link asks for 7 d, which is not in the page's cache.
    await page.evaluate(() => { location.hash = location.hash + '?relays=7d'; });
    await page.waitForSelector('[data-testid="obs-relays-error"]', { timeout: 20000 });
    let s = await state();
    assert.deepEqual(s.buttons, ['24 h:false:false', '7 d:true:true']);
    assert.ok(/answered with an error \(500\)/.test(s.text), s.text);
    fail = false;
    await page.locator('[data-testid="obs-relays-retry"]').tap();
    await page.waitForSelector('[data-testid="obs-relays"]');
    s = await state();
    assert.deepEqual(s.buttons, ['24 h:false:false', '7 d:true:true']);
    assert.equal(s.focus, '24', 'focus on the window button that can take it');
    await ctx.close();
  });

  await step('375x560 a late answer leaves the focus and the scroll with a reader who moved on; the score breakdown stays open', async () => {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    let hold = null;
    await page.route('**/api/observers/*/relays*', async (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      if (h === 168) await new Promise(r => { hold = r; });
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(h)) }).catch(() => {});
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A + '?section=score', { waitUntil: 'domcontentloaded' });
    await section(page);
    await page.locator('.obs-relays-win[data-hours="168"]').tap();
    await page.evaluate(() => { document.getElementById('obsDaysSelect').focus(); window.scrollTo(0, 0); });
    await page.waitForFunction(() => window.scrollY === 0);
    hold();
    await page.waitForSelector('[data-testid="obs-relays"][data-hours="168"]', { state: 'attached' });
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => ({ focus: document.activeElement && document.activeElement.id, y: window.scrollY, hash: location.hash }));
    assert.equal(r.focus, 'obsDaysSelect', JSON.stringify(r));
    assert.equal(r.y, 0, JSON.stringify(r));
    assert.match(r.hash, /section=score&relays=7d/);
    await ctx.close();
  });

  await step('1280x800 a withheld dependency and no visible one: no contradiction', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.route('**/api/observers/*/relays*', (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      const r = routed(h);
      r.nodes = r.nodes.filter(n => !n.dependency);
      r.totals.withheld_hops = 1;
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(r) });
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    const s = await section(page);
    assert.ok(s.text.includes('No visible repeater met the dependency rule; at least one withheld repeater did.'), s.text);
    assert.ok(s.text.includes('1 hop withheld. It met the dependency rule.'), s.text);
    assert.ok(!s.text.includes('No repeater met the dependency rule'), s.text);
    await ctx.close();
  });

  await step('1280x800 ?section=neighbors does not wait for a slow relays answer', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    let released;
    const slow = new Promise(r => { released = r; });
    await page.route('**/api/observers/*/relays*', async (route) => {
      await slow;
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(24)) }).catch(() => {});
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A + '?section=neighbors', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const h = document.getElementById('obsNeighborsHeading');
      const r = h && h.getBoundingClientRect();
      return r && r.top >= 0 && r.top < innerHeight / 2 && window.scrollY > 0;
    }, null, { timeout: 15000 });
    assert.equal(await page.locator('[data-testid="obs-relays"]').count(), 0, 'relays still pending while the page scrolled');
    released();
    await section(page);
    await ctx.close();
  });

  for (const scheme of ['light', 'dark']) {
    await step('375x560 touch ' + scheme + ': cold Home, real taps to the section, fits the screen', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, colorScheme: scheme });
      const page = await ctx.newPage();
      await page.route('**/api/observers/*/relays*', (route) => {
        const h = Number(new URL(route.request().url()).searchParams.get('hours'));
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(h)) });
      });
      await page.addInitScript((s) => { try { localStorage.setItem('meshcore-theme', s); } catch (e) {} }, scheme);
      await page.goto(BASE + '/?r=' + Date.now() + '#/', { waitUntil: 'domcontentloaded' });
      const tap = async (sel) => {
        const el = page.locator(sel).first();
        let r;
        for (let i = 0; ; i++) {
          await el.waitFor({ state: 'visible', timeout: 15000 });
          r = await el.evaluate((e) => {
            e.scrollIntoView({ block: 'center', inline: 'nearest' });
            const q = e.getBoundingClientRect();
            const x = q.left + Math.min(q.width / 2, 60), y = q.top + q.height / 2;
            const t = document.elementFromPoint(x, y);
            return { replaced: !e.isConnected || !q.width, x, y, left: q.left, right: q.right, top: q.top, bottom: q.bottom, h: q.height,
              hit: t === e || e.contains(t) ? '' : (t ? t.tagName + '.' + String(t.className) : 'nothing') };
          });
          if (!r.replaced) break;
          assert(i < 10, sel + ' keeps being replaced');
          await page.waitForTimeout(100);
        }
        assert(r.left >= 0 && r.right <= 376 && r.top >= 0 && r.bottom <= 561, sel + ' off screen ' + JSON.stringify(r));
        assert(!r.hit, sel + ' covered by ' + r.hit);
        await page.touchscreen.tap(r.x, r.y);
        return r;
      };
      if (await page.locator('#chooseExp').isVisible().catch(() => false)) await tap('#chooseExp');
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="observers"]');
      await tap('#obsTable tr[data-observer-id="' + A + '"] td');
      await page.waitForTimeout(400); // the slide-over's open transition
      await tap('.slide-over a.btn-primary, a.btn-primary[href^="#/observers/"]');
      await section(page);
      await tap('[data-testid="obs-relays-more"]');
      const btn = await tap('.obs-relays-win[data-hours="168"]');
      assert(btn.h >= 44, '7 d button is ' + btn.h + ' px tall');
      await page.waitForSelector('[data-testid="obs-relays"][data-hours="168"]');
      const r = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.obs-relays-row')].map(e => e.getBoundingClientRect());
        const card = document.querySelector('.obs-relays-card');
        const c = card.getBoundingClientRect();
        return {
          // #1634 made the page fit a phone; review 15 asserts it here too.
          // innerWidth grows with the content here, so compare with the 375.
          pageWidth: document.documentElement.scrollWidth,
          cardRight: c.right, cardLeft: c.left, cardOverflow: card.scrollWidth - card.clientWidth,
          outside: rows.filter(q => q.left < 0 || q.right > 375 + 0.5).length,
          rows: rows.length,
          bar: getComputedStyle(document.querySelector('.obs-relays-dep .obs-relays-bar-fill')).backgroundColor,
          warning: (() => { const p = document.createElement('span'); p.style.color = 'var(--warning)'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })(),
        };
      });
      assert.equal(r.rows, 16);
      assert.equal(r.outside, 0, 'rows outside the screen');
      assert(r.cardLeft >= 0 && r.cardRight <= 375 + 0.5 && r.cardOverflow <= 0, 'section card wider than the screen: ' + JSON.stringify(r));
      assert.equal(r.bar, r.warning, 'dependency bar uses --warning');
      assert.ok(r.pageWidth <= 375, 'the page scrolls sideways: ' + r.pageWidth + ' > 375');
      const pressed = await page.evaluate(() => {
        const b = document.querySelector('.obs-relays-win[aria-pressed="true"]');
        const probe = (v) => { const p = document.createElement('span'); p.style.color = 'var(' + v + ')'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; };
        const cs = getComputedStyle(b);
        return { color: cs.color, bg: cs.backgroundColor, onAccent: probe('--text-on-accent'), strong: probe('--accent-strong') };
      });
      assert.equal(pressed.color, pressed.onAccent, 'pressed button text: ' + JSON.stringify(pressed));
      assert.equal(pressed.bg, pressed.strong, 'pressed button surface: ' + JSON.stringify(pressed));
      assert.match(await page.evaluate(() => location.hash), /relays=7d/);
      await page.locator('#obsRelaysHeading').evaluate(e => e.scrollIntoView({ block: 'start' }));
      await page.evaluate(() => window.scrollBy(0, -60));
      await shot(page, '951-375-' + scheme);
      await ctx.close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
