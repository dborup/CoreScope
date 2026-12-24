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
//     (More, Observers, the row, the detail button, then "7 d"): every row
//     and the card inside the screen, 44 px window buttons.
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
    assert.ok(s.text.includes('3 hops withheld. A repeater this traffic depends on may be among them.'));
    assert.ok(s.text.includes("150 direct packets don't show where they came from and are left out."));
    assert.ok(s.text.includes('We could name 96% of hops. 13% of packets used 1-byte hashes and are shown as unknown.'));
    assert.equal(await page.evaluate(() => window.__pwn951), undefined, 'hostile name ran');
    assert.equal(s.rows, 10);
    await page.locator('[data-testid="obs-relays-more"]').click();
    s = await section(page);
    assert.equal(s.rows, 14);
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
          // The page's own width is not asserted: the Recent Packets table
          // further down is wider than 375 px on master already.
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
