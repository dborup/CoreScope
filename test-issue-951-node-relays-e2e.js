#!/usr/bin/env node
'use strict';

// #951 M2 — "Where this node's traffic goes" on the node page.
//
// Against a local server on the (freshened) e2e fixture:
//  1. 1280x800, the real GET /api/nodes/{pubkey}/relays: a cold
//     #/nodes/{pk} shows the card closed and asks nothing; a click on it
//     asks hours=24 once, writes ?section=relays, and shows the packet
//     count of the API in node wording (the fixture's 24 h is thin, so the
//     "Not enough flood traffic" note; then "7 d" shows the API's rows).
//     Closing drops ?section=relays; opening again asks nothing new.
//  2. 1280x800, a routed answer (dependency, withheld hop, hostile name):
//     ?section=relays&relays=7d opens the card, asks hours=168 once and
//     scrolls it into view; "24 h" writes the hash without a history entry;
//     a reload keeps the open card.
//  3. 375x560 with touch, light and dark, from a cold Home with real taps
//     (More, Nodes, search, the row, the card, then "7 d"): the
//     card, its rows and the page inside the screen, a 44 px toggle and
//     44 px window buttons.
// Optional: SCREENSHOT_DIR=<dir> saves one screenshot per viewport/theme.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
// "1000💥Repeater G2": the fixture repeater with the most relayed packets.
const G2 = '1000009e310d729534b70faa33a1abe5cd5e45d594f72f786febccbb770b7e74';
// "Endor Station": a plain name to search for on the phone.
const ENDOR = '953575641aa4086b13f8572a7e832cfa455e753a2b2fcf4bf6bc7e97b0987809';
const HOSTILE = '<img src=x onerror="window.__pwn951n=1">';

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
    resolved: true, layer: 1, packets: 400, share: 0.5, sole_packets: 20, sole_share: 0.02, sender_areas: 4, dependency: false }, extra || {});
}
function routed(pk, hours) {
  const nodes = [
    node(key('aa11'), { name: 'DK_5550_R01_BIRKENDE', dependency: true, share: 0.7, sole_share: 0.52, sole_packets: 420, sender_areas: 6, kommune: { code: '0430', name: 'Faaborg-Midtfyn' } }),
    node(key('aa12'), { name: HOSTILE, share: 0.44, sole_share: 0.03, layer: 3 }),
  ];
  for (let i = 0; i < 8; i++) nodes.push(node(key('b' + String(i).padStart(3, '0')), { name: 'Carrier ' + i + ' with a long station name that must not widen the phone', share: 0.4 - i * 0.03, sole_share: 0.01, layer: 2 }));
  return {
    anchor: { kind: 'node', id: pk, name: 'Routed' },
    window: { hours, since: new Date(Date.now() - hours * 3600e3).toISOString(), max_hours: 168, max_packets: 2000 },
    totals: { packets: 812, observations: 9100, flood_observations: 8900, direct_observations: 200, direct_packets: 0, zero_hop_packets: 12,
      hops: 22000, unresolved_hops: 880, one_byte_packets: 0, withheld_hops: 1, withheld_dependency: false, truncated: false, skipped_copies: 1234 },
    rules: { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 },
    nodes, edges: [],
  };
}

async function card(page) {
  await page.waitForSelector('#node-relays [data-testid="obs-relays"]', { timeout: 20000 });
  return page.evaluate(() => {
    const root = document.querySelector('#node-relays [data-testid="obs-relays"]');
    return {
      hours: root.getAttribute('data-hours'),
      summary: root.querySelector('.obs-relays-summary').textContent,
      text: root.textContent,
      deps: [...root.querySelectorAll('[data-testid="obs-relays-dep-row"]')].map(r => r.querySelector('.obs-relays-name').textContent),
      pressed: [...root.querySelectorAll('.obs-relays-win')].map(b => b.textContent + ':' + b.getAttribute('aria-pressed')),
    };
  });
}
const relaysAsked = (page, list) => page.on('request', r => {
  if (/\/api\/nodes\/[0-9a-f]+\/relays\?/.test(r.url())) list.push(new URL(r.url()).searchParams.get('hours'));
});

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const api = await (await fetch(BASE + '/api/nodes/' + G2 + '/relays')).json();
  assert.equal(api.anchor.kind, 'node');
  assert.ok(api.totals.packets > 0, 'the fixture node relayed nothing in 24 h: ' + JSON.stringify(api.totals));
  console.log('\n=== #951 M2 node relays (E2E) ===');

  await step('1280x800 real answer: closed until opened, one request, counts and wording from the API', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    relaysAsked(page, asked);
    await page.goto(BASE + '/?r=' + Date.now() + '#/nodes/' + G2, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#node-relays [data-testid="node-relays-toggle"]', { timeout: 20000 });
    await page.waitForSelector('#fullPathsContent table, #fullPathsContent .text-muted:not(:has(.spinner))', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(500);
    assert.deepEqual(asked, [], 'asked with the page');
    assert.equal(await page.locator('#node-relays details').evaluate(d => d.open), false);
    await page.locator('#node-relays [data-testid="node-relays-toggle"]').click();
    const s = await card(page);
    assert.deepEqual(asked, ['24']);
    assert.match(await page.evaluate(() => location.hash), /\?section=relays$/);
    assert.equal(s.summary, 'Last 24 h · ' + api.totals.packets.toLocaleString('en-US') + ' packet' + (api.totals.packets === 1 ? '' : 's') + ' it sent or relayed');
    if (api.totals.packets < api.rules.dependency_min_packets) {
      // The fixture's thin day: the empty note in place of rows.
      assert.ok(s.text.includes('Not enough flood traffic in 24 h (' + api.totals.packets + ' packets). Try 7 d.'), s.text);
    } else {
      assert.equal(s.deps.length, api.nodes.filter(n => n.dependency).length);
      if (!s.deps.length) assert.ok(s.text.includes('the only way out for'), s.text);
    }
    assert.ok(!s.text.includes('Only way in') && !s.text.includes('this observer'), 'observer wording on the node page');
    assert.ok(s.text.includes("Sent counts only this node's own adverts"), s.text);
    assert.deepEqual(s.pressed, ['24 h:true', '7 d:false']);
    await page.locator('#node-relays').scrollIntoViewIfNeeded();
    await shot(page, '951m2-1280-real');
    await page.locator('#node-relays [data-testid="node-relays-toggle"]').click();
    await page.waitForFunction(() => !/section=relays/.test(location.hash), null, { timeout: 5000 }); // toggle fires after the click
    await page.locator('#node-relays [data-testid="node-relays-toggle"]').click();
    await card(page);
    assert.deepEqual(asked, ['24'], 'asked again on reopen');
    // 7 d on the real answer: the API's count, verdict and named rows.
    const api7 = await (await fetch(BASE + '/api/nodes/' + G2 + '/relays?hours=168')).json();
    await page.locator('#node-relays .obs-relays-win[data-hours="168"]').click();
    await page.waitForSelector('#node-relays [data-testid="obs-relays"][data-hours="168"]');
    const s7 = await card(page);
    assert.deepEqual(asked, ['24', '168']);
    assert.ok(s7.summary.startsWith('Last 7 d · ' + api7.totals.packets.toLocaleString('en-US') + ' packet'), s7.summary);
    if (api7.totals.packets >= api7.rules.dependency_min_packets) {
      assert.equal(s7.deps.length, api7.nodes.filter(n => n.dependency).length);
    }
    assert.match(await page.evaluate(() => location.hash), /section=relays&relays=7d$/);
    await ctx.close();
  });

  await step('1280x800 deep link: ?section=relays&relays=7d opens, scrolls, 24 h without a history entry, reload keeps it', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    await page.route('**/api/nodes/*/relays*', (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      asked.push(h);
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(G2, h)) });
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/nodes/' + G2 + '?section=relays&relays=7d', { waitUntil: 'domcontentloaded' });
    let s = await card(page);
    assert.deepEqual(asked, [168]);
    assert.equal(s.hours, '168');
    assert.deepEqual(s.deps, ['DK_5550_R01_BIRKENDE']);
    assert.ok(s.text.includes('Only way out (all copies went on through it)'), s.text);
    assert.ok(s.text.includes('In the last 7 d, 52% of packets went on only through DK_5550_R01_BIRKENDE. If it goes down, other routes may or may not take over.'), s.text);
    assert.ok(s.text.includes('1 hop withheld.'), s.text);
    assert.ok(s.text.includes('1,234 copies on which this node could not be named (another route, or a hash it shares) are left out.'), s.text); // #1719
    assert.ok(s.text.includes(HOSTILE), 'hostile name kept as text');
    assert.equal(await page.evaluate(() => window.__pwn951n), undefined, 'hostile name ran');
    // The deep-link scroll holds the card in view while the page fills in.
    await page.waitForFunction(() => {
      const r = document.getElementById('node-relays').getBoundingClientRect();
      const box = document.getElementById('nodeFullBody').getBoundingClientRect();
      return r.top >= box.top - 2 && r.top < box.top + 200;
    }, null, { timeout: 15000 });
    const before = await page.evaluate(() => history.length);
    await page.locator('#node-relays .obs-relays-win[data-hours="24"]').click();
    await page.waitForSelector('#node-relays [data-testid="obs-relays"][data-hours="24"]');
    assert.equal(await page.evaluate(() => history.length), before, 'a history entry per window');
    assert.match(await page.evaluate(() => location.hash), /section=relays/);
    assert.doesNotMatch(await page.evaluate(() => location.hash), /relays=7d/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    s = await card(page);
    assert.equal(s.hours, '24');
    assert.deepEqual(asked, [168, 24, 24]);
    await shot(page, '951m2-1280-routed');
    await ctx.close();
  });

  for (const scheme of ['light', 'dark']) {
    await step('375x560 touch ' + scheme + ': cold Home, real taps to the card, fits the screen', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, colorScheme: scheme });
      const page = await ctx.newPage();
      const asked = [];
      await page.route('**/api/nodes/*/relays*', (route) => {
        const h = Number(new URL(route.request().url()).searchParams.get('hours'));
        asked.push(h);
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(ENDOR, h)) });
      });
      await page.addInitScript((s) => {
        try {
          localStorage.setItem('meshcore-theme', s);
          // The first-visit gesture tips, as other phone suites do.
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        } catch (e) {}
      }, scheme);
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
        // Playwright's touch tap goes to the element. A raw touchscreen.tap at
        // the probed point is moved to the favourite star beside it in a node
        // row (touch adjustment), which stars the node instead of opening it.
        await el.tap();
        return r;
      };
      if (await page.locator('#chooseExp').isVisible().catch(() => false)) await tap('#chooseExp');
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="nodes"]');
      await page.waitForSelector('#nodeSearch');
      await tap('#nodeSearch');
      await page.keyboard.type('Endor');
      await page.waitForFunction(() => /search=Endor/.test(location.hash), null, { timeout: 15000 });
      await page.waitForSelector('tr[data-key="' + ENDOR + '"]', { timeout: 15000 });
      await page.waitForTimeout(800); // the debounced search's fetch redraws the list
      await tap('tr[data-key="' + ENDOR + '"] td'); // a phone opens the full page at once
      await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, ENDOR, { timeout: 15000 })
        .catch(async (e) => { throw new Error('no node page: ' + await page.evaluate(() => location.hash)); });
      await page.waitForSelector('#node-relays [data-testid="node-relays-toggle"]', { timeout: 20000 });
      assert.deepEqual(asked, [], 'asked with the page');
      const toggle = await tap('#node-relays [data-testid="node-relays-toggle"]');
      assert(toggle.h >= 44, 'toggle is ' + toggle.h + ' px tall');
      await card(page);
      const btn = await tap('#node-relays .obs-relays-win[data-hours="168"]');
      assert(btn.h >= 44, '7 d button is ' + btn.h + ' px tall');
      await page.waitForSelector('#node-relays [data-testid="obs-relays"][data-hours="168"]');
      assert.deepEqual(asked, [24, 168]);
      const r = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#node-relays .obs-relays-row')].map(e => e.getBoundingClientRect());
        const c0 = document.getElementById('node-relays');
        const c = c0.getBoundingClientRect();
        return {
          pageWidth: document.documentElement.scrollWidth,
          cardRight: c.right, cardLeft: c.left, cardOverflow: c0.scrollWidth - c0.clientWidth,
          outside: rows.filter(q => q.left < 0 || q.right > 375 + 0.5).length,
          rows: rows.length,
        };
      });
      assert.ok((await page.locator('#node-relays').innerText()).includes('1,234 copies on which this node could not be named (another route, or a hash it shares) are left out.'), 'the skipped-copies note (#1719)');
      assert.equal(r.rows, 10);
      assert.equal(r.outside, 0, 'rows outside the screen');
      assert(r.cardLeft >= 0 && r.cardRight <= 375 + 0.5 && r.cardOverflow <= 0, 'card wider than the screen: ' + JSON.stringify(r));
      assert.ok(r.pageWidth <= 375, 'the page scrolls sideways: ' + r.pageWidth + ' > 375');
      assert.match(await page.evaluate(() => location.hash), /section=relays&relays=7d/);
      await page.locator('#node-relays').evaluate(e => e.scrollIntoView({ block: 'start' }));
      await shot(page, '951m2-375-' + scheme);
      await ctx.close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
