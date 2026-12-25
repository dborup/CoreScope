#!/usr/bin/env node
'use strict';

// #951 M3 — the relays answer drawn as a layered graph ("Show as a graph"
// under the relays list on the observer page and the node page).
//
// Against a local server on the (freshened) e2e fixture:
//  1. 1280x800 observer page, the real GET /api/observers/{id}/relays: the
//     graph is closed and not drawn until a click, asks the server nothing,
//     draws every link of the answer and lists each one as text, puts the
//     observer on the right (in view when it opens) and farther hops to the
//     left, draws each arrow head in its line's colour, writes
//     ?relaysGraph=1 without a history entry; a reload opens
//     the same picture; closing drops the parameter.
//  2. 1280x800, a routed answer over the caps (150 repeaters, 250 links,
//     a hostile name, a dependency, 3 withheld hops, cut by the server):
//     one line says what was left out and why, the drawing holds at most 60 repeaters, the name stays
//     text, the dependency has the --warning outline; opened by keyboard
//     (Enter), Tab reaches the scroll box and then a node link; while open
//     no redraw without an action; a window switch while closed draws
//     nothing.
//  3. 375x560 touch, light and dark, from a cold Home by real taps (More,
//     Observers, the row, the detail button, "Show as a graph"): the button
//     sits under the list, 44 px tall; the drawing scrolls in its own box
//     and the page never scrolls sideways.
//  4. 375x560 touch, the real answer and a 60-repeater answer: a vertical
//     swipe that starts on the drawing scrolls the box to its end and then
//     the page on; a sideways swipe moves the box, never the page (raw CDP
//     touch events; PR review F1).
//  5. The node page card at 1280x800 and 375x560: the graph of the real
//     GET /api/nodes/{pubkey}/relays answer with the node on the right and
//     its links leaving it. No fixture node reaches the list's 50-packet
//     minimum (below it the section shows a note and no rows, and so no
//     graph), so the real answer is served with only totals.packets
//     raised to 60.
// Optional: SCREENSHOT_DIR=<dir> saves one screenshot per case.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
// lutin-observer-1: the fixture observer with the most flood observations
// (34 links on the fixture).
const A = '1F445B75F5EB65EEC244A17A1E8660812A2529727A2329DDA37C44684D8841EA';
// A fixture repeater whose node-mode answer has links.
const G2 = '1000009e310d729534b70faa33a1abe5cd5e45d594f72f786febccbb770b7e74';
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
// routed: 150 named repeaters in 6 hop distances and 250 links, over the
// drawing's caps (60 repeaters, 120 links).
function routed(hours) {
  const nodes = [], edges = [];
  for (let i = 0; i < 150; i++) {
    nodes.push({ key: key('a' + String(i).padStart(3, '0')), prefix: 'A' + String(i).padStart(3, '0'), name: 'Relay ' + i, role: 'repeater', lat: 56, lon: 10,
      resolved: true, layer: 1 + (i % 6), packets: 400 - i, share: 0.5, sole_packets: 5, sole_share: 0.01, sender_areas: 3, dependency: false });
  }
  nodes[0].name = HOSTILE;
  nodes[0].dependency = true;
  nodes[0].sole_share = 0.3;
  nodes[0].sole_packets = 300;
  for (let i = 0; i < 150; i++) {
    const n = nodes[i];
    const nearer = nodes.find((m, j) => m.layer === n.layer - 1 && j % 7 === i % 7) || null;
    edges.push({ from: n.key, to: n.layer === 1 ? A : (nearer ? nearer.key : A), count: 500 - i * 3 });
  }
  for (let i = 0; edges.length < 250; i++) {
    const a = nodes[(i * 37) % 150], b = nodes[(i * 53 + 11) % 150];
    if (a.layer === b.layer + 1) edges.push({ from: a.key, to: b.key, count: 3 + (i % 40) });
    if (i > 5000) break;
  }
  return {
    anchor: { kind: 'observer', id: A, name: 'lutin-observer-1' },
    window: { hours, since: new Date(Date.now() - hours * 3600e3).toISOString(), max_hours: 168 },
    totals: { packets: 3214, observations: 9100, flood_observations: 8900, direct_observations: 200, direct_packets: 150, zero_hop_packets: 12,
      hops: 22000, unresolved_hops: 880, one_byte_packets: 418, withheld_hops: 3, withheld_dependency: false, truncated: true },
    rules: { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 },
    nodes, edges,
  };
}

// tall60: 60 named repeaters in 5 hop distances of 12, each on one link
// to the next hop nearer the observer: at the drawing's cap, and taller
// than a phone screen.
function tall60() {
  const nodes = [], edges = [];
  for (let i = 0; i < 60; i++) {
    const layer = 1 + Math.floor(i / 12);
    nodes.push({ key: key('b' + String(i).padStart(3, '0')), prefix: 'B' + String(i).padStart(3, '0'), name: 'Hop ' + layer + ' relay ' + (i % 12), role: 'repeater',
      lat: 56, lon: 10, resolved: true, layer, packets: 300 - i, share: 0.3, sole_packets: 5, sole_share: 0.01, sender_areas: 3, dependency: false });
  }
  nodes.forEach((n, i) => edges.push({ from: n.key, to: n.layer === 1 ? A : nodes[i - 12].key, count: 200 - i }));
  const r = routed(24);
  return Object.assign(r, { nodes, edges, totals: Object.assign({}, r.totals, { withheld_hops: 0, truncated: false }) });
}

// graphState: what the drawing shows, read from the page.
function graphState(page, scope) {
  return page.evaluate((scope) => {
    const root = document.querySelector(scope);
    const box = root.querySelector('[data-testid="obs-relays-graph-box"]');
    const btn = root.querySelector('[data-testid="obs-relays-graph-toggle"]');
    const body = root.querySelector('[data-testid="obs-relays-graph-body"]');
    const out = {
      expanded: btn && btn.getAttribute('aria-expanded'),
      button: btn && btn.textContent,
      buttonH: btn && btn.getBoundingClientRect().height,
      bodyHidden: body ? body.hidden : null,
      svgs: root.querySelectorAll('svg.obs-relays-graph-svg').length,
      pageWidth: document.documentElement.scrollWidth,
      hash: location.hash,
      histLen: history.length,
    };
    if (!box || body.hidden) return out;
    const b = box.getBoundingClientRect();
    out.box = { left: b.left, right: b.right, top: b.top, bottom: b.bottom, scrollW: box.scrollWidth, clientW: box.clientWidth };
    out.nodes = [...box.querySelectorAll('[data-testid="obs-relays-graph-node"]')].map(g => {
      const r = g.querySelector('rect');
      const q = r.getBoundingClientRect();
      return { key: g.getAttribute('data-key'), x: Number(r.getAttribute('x')), tag: g.tagName.toLowerCase(), cls: g.getAttribute('class'),
        left: q.left, right: q.right, text: g.querySelector('text').textContent, stroke: getComputedStyle(r).stroke };
    });
    out.edges = box.querySelectorAll('[data-testid="obs-relays-graph-edge"]').length;
    out.links = [...root.querySelectorAll('[data-testid="obs-relays-graph-links"] li')].map(li => li.textContent);
    const n = root.querySelector('[data-testid="obs-relays-graph-note"]');
    out.notes = root.querySelectorAll('[data-testid="obs-relays-graph-note"]').length;
    out.note = n ? n.textContent : '';
    // The picture without the per-page marker ids.
    out.picture = box.querySelector('svg').outerHTML.replace(/obsRelaysArrow\d+/g, 'M');
    return out;
  }, scope);
}

function expectedNodes(resp) {
  const keys = new Set();
  resp.edges.forEach(e => { [e.from, e.to].forEach(k => { if (k !== resp.anchor.id) keys.add(k); }); });
  return keys;
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const api = await (await fetch(BASE + '/api/observers/' + A + '/relays?hours=24')).json();
  const apiNode = await (await fetch(BASE + '/api/nodes/' + G2 + '/relays?hours=24')).json();
  console.log('\n=== #951 M3 relay graph (E2E) ===');
  assert.ok(api.edges.length > 0 && api.edges.length <= 120, 'fixture observer links: ' + api.edges.length);
  assert.ok(apiNode.edges.length > 0, 'fixture node links: ' + apiNode.edges.length);

  await step('1280x800 observer, real answer: closed until a click, every link drawn and listed, observer on the right, deep link', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    page.on('request', r => { if (/\/relays\?/.test(r.url())) asked.push(new URL(r.url()).searchParams.get('hours')); });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="obs-relays-graph-toggle"]', { timeout: 20000 });
    let s = await graphState(page, '#obsRelaysRegion');
    assert.equal(s.expanded, 'false');
    assert.equal(s.button, 'Show as a graph');
    assert.equal(s.svgs, 0, 'drawn before the click');
    const histLen = s.histLen;
    await page.locator('[data-testid="obs-relays-graph-toggle"]').scrollIntoViewIfNeeded();
    await page.locator('[data-testid="obs-relays-graph-toggle"]').click();
    await page.waitForSelector('svg.obs-relays-graph-svg');
    s = await graphState(page, '#obsRelaysRegion');
    assert.deepEqual(asked, ['24'], 'the graph asked the server');
    assert.equal(s.expanded, 'true');
    assert.equal(s.edges, api.edges.length, 'every link drawn');
    assert.equal(s.links.length, api.edges.length, 'every link listed as text');
    const want = expectedNodes(api);
    assert.equal(s.nodes.length, want.size + 1, 'repeaters on a link, and the observer');
    s.nodes.forEach(n => assert.ok(n.key === A || want.has(n.key), 'unexpected node ' + n.key));
    // Every repeater the answer has on no link is missing for that reason,
    // and the note says so (review F3); the drawing's limit is not reached.
    const unlinked = api.nodes.length - want.size;
    assert.ok(unlinked > 0 && !api.totals.truncated && !api.totals.withheld_hops, 'fixture: ' + JSON.stringify([unlinked, api.totals]));
    assert.equal(s.note, 'Drawn: ' + want.size + ' of ' + api.nodes.length + ' repeaters and ' + api.edges.length + ' of ' + api.edges.length + ' links. '
      + unlinked + ' repeater' + (unlinked === 1 ? ' has' : 's have') + ' no link seen ' + api.rules.min_edge_count + ' or more times. Every repeater is in the list above.');
    console.log('    note: ' + s.note);
    // Columns: the observer on the right, a farther hop never right of a nearer one.
    const anchor = s.nodes.find(n => n.key === A);
    const layer = {};
    api.nodes.forEach(n => { layer[n.key] = Math.max(1, n.layer || 1); });
    s.nodes.forEach(n => { if (n.key !== A) assert.ok(n.x < anchor.x, n.key + ' right of the observer'); });
    s.nodes.forEach(a => s.nodes.forEach(b => {
      if (a.key !== A && b.key !== A && layer[a.key] < layer[b.key]) assert.ok(a.x > b.x, a.key + ' (hop ' + layer[a.key] + ') left of ' + b.key);
    }));
    assert.ok(anchor.left >= s.box.left - 0.5 && anchor.right <= s.box.right + 0.5, 'the observer is in view when the graph opens: ' + JSON.stringify([anchor, s.box]));
    assert.ok(s.nodes.filter(n => n.cls.includes('obs-relays-graph-unknown')).every(n => n.tag === 'g' && n.text.startsWith('?')), 'unnamed hashes are dashed boxes, no links');
    assert.ok(s.nodes.filter(n => n.tag === 'a').length > 0, 'named repeaters are links');
    // Each arrow head is drawn in its own line's colour (review F5).
    const heads = await page.evaluate(() => [...document.querySelectorAll('#obsRelaysRegion [data-testid="obs-relays-graph-edge"]')].map(p => {
      const id = p.getAttribute('marker-end').replace(/^url\(#|\)$/g, '');
      const head = document.getElementById(id).querySelector('path');
      const ls = getComputedStyle(p), hs = getComputedStyle(head);
      return { dashed: p.classList.contains('obs-relays-graph-edge-unknown'), line: ls.stroke + ' ' + ls.strokeOpacity, head: hs.fill + ' ' + hs.fillOpacity };
    }));
    assert.ok(heads.some(h => h.dashed) && heads.some(h => !h.dashed), 'both kinds of line: ' + JSON.stringify(heads.slice(0, 3)));
    heads.forEach(h => assert.equal(h.head, h.line, 'arrow head colour vs line colour'));
    assert.match(s.hash, /relaysGraph=1/);
    assert.match(s.hash, /section=relays/);
    assert.equal(s.histLen, histLen, 'a history entry was added');
    assert.ok(s.pageWidth <= 1280);
    await shot(page, '951-m3-1280-real');

    // A reload opens the same picture.
    const picture = s.picture;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('svg.obs-relays-graph-svg', { timeout: 20000 });
    const again = await graphState(page, '#obsRelaysRegion');
    assert.equal(again.expanded, 'true');
    assert.equal(again.picture, picture, 'a different picture for the same data');

    await page.locator('[data-testid="obs-relays-graph-toggle"]').click();
    const closed = await graphState(page, '#obsRelaysRegion');
    assert.equal(closed.bodyHidden, true);
    assert.equal(closed.button, 'Show as a graph');
    assert.doesNotMatch(closed.hash, /relaysGraph/);
    await ctx.close();
  });

  await step('1280x800 routed answer over the caps: one line says so, the name stays text, keyboard, no redraw while closed', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    await page.route('**/api/observers/*/relays*', (route) => {
      const h = Number(new URL(route.request().url()).searchParams.get('hours'));
      asked.push(h);
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routed(h)) });
    });
    await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A + '?section=relays', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="obs-relays-graph-toggle"]', { timeout: 20000 });
    await page.locator('[data-testid="obs-relays-graph-toggle"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('svg.obs-relays-graph-svg');
    const s = await graphState(page, '#obsRelaysRegion');
    assert.equal(s.notes, 1, 'one line');
    // Every repeater is on a link, so all that is missing is the drawing's
    // limit (review F3), and the server's cut is said too (review F4).
    const m = s.note.match(/^Drawn: (\d+) of 150 repeaters and (\d+) of 250 links\. (\d+) repeaters and (\d+) links are left out by the drawing's limit of 60 repeaters and 120 links\. Every repeater is in the list above\. The server cut its answer to stay fast, so more repeaters and links may exist than it sent\. 3 withheld hops are not drawn\.$/);
    assert.ok(m, s.note);
    assert.equal(Number(m[1]) + Number(m[3]), 150, s.note);
    assert.equal(Number(m[2]) + Number(m[4]), 250, s.note);
    assert.equal(Number(m[1]), s.nodes.length - 1, 'repeaters drawn');
    assert.equal(Number(m[2]), s.edges, 'links drawn');
    assert.ok(s.nodes.length - 1 <= 60 && s.edges <= 120, s.nodes.length + ' nodes, ' + s.edges + ' links');
    assert.equal(s.links.length, s.edges);
    const host = s.nodes.find(n => n.key === key('a000'));
    assert.ok(host, 'the heaviest repeater is drawn');
    assert.ok(host.text.startsWith('<img'), 'the hostile name is text: ' + host.text);
    assert.equal(await page.evaluate(() => window.__pwn951), undefined);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#obsRelaysRegion img').length), 0);
    const warning = await page.evaluate(() => { const p = document.createElementNS('http://www.w3.org/2000/svg', 'rect'); p.style.stroke = 'var(--warning)'; document.querySelector('svg.obs-relays-graph-svg').appendChild(p); const c = getComputedStyle(p).stroke; p.remove(); return c; });
    assert.ok(host.cls.includes('obs-relays-graph-dep') && host.stroke === warning, 'dependency outline: ' + host.stroke + ' vs ' + warning);

    // Keyboard: Tab goes to the scroll box, then into a node link.
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-testid')), 'obs-relays-graph-box');
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => { const a = document.activeElement; return { tag: a.tagName.toLowerCase(), href: a.getAttribute('href'), page: document.documentElement.scrollWidth }; });
    assert.equal(focused.tag, 'a');
    assert.match(focused.href, /^#\/nodes\/[0-9a-f]{64}$/);

    // No redraw without an action (no timer).
    await page.evaluate(() => { window.__graph951 = document.querySelector('svg.obs-relays-graph-svg'); });
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => document.querySelector('svg.obs-relays-graph-svg') === window.__graph951), true, 'redrawn on its own');

    // Closed, then a window switch: the new section draws no graph.
    await page.locator('[data-testid="obs-relays-graph-toggle"]').click();
    await page.locator('.obs-relays-win[data-hours="168"]').click();
    await page.waitForSelector('[data-testid="obs-relays"][data-hours="168"]');
    const after = await graphState(page, '#obsRelaysRegion');
    assert.equal(after.expanded, 'false');
    assert.equal(after.svgs, 0, 'drawn while closed');
    assert.deepEqual(asked, [24, 168]);
    await shot(page, '951-m3-1280-routed');
    await ctx.close();
  });

  for (const scheme of ['light', 'dark']) {
    await step('375x560 touch ' + scheme + ': cold Home, real taps, the list first, the graph scrolls in its own box', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, colorScheme: scheme });
      const page = await ctx.newPage();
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
      await page.waitForSelector('[data-testid="obs-relays-graph-toggle"]', { timeout: 20000 });
      const order = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#obsRelaysRegion .obs-relays-row')].filter(e => e.getClientRects().length);
        const btn = document.querySelector('[data-testid="obs-relays-graph-toggle"]');
        return { rows: rows.length, lastRow: rows.length ? rows[rows.length - 1].getBoundingClientRect().bottom : null, btn: btn.getBoundingClientRect().top,
          svgs: document.querySelectorAll('svg.obs-relays-graph-svg').length };
      });
      assert.ok(order.rows > 0 && order.btn > order.lastRow, 'the list comes first: ' + JSON.stringify(order));
      assert.equal(order.svgs, 0, 'drawn before the tap');
      const btn = await tap('[data-testid="obs-relays-graph-toggle"]');
      assert(btn.h >= 44, 'the graph button is ' + btn.h + ' px tall');
      await page.waitForSelector('svg.obs-relays-graph-svg');
      await page.locator('[data-testid="obs-relays-graph-box"]').evaluate(e => e.scrollIntoView({ block: 'center' }));
      const s = await graphState(page, '#obsRelaysRegion');
      assert.ok(s.pageWidth <= 375, 'the page scrolls sideways: ' + s.pageWidth);
      assert.ok(s.box.left >= 0 && s.box.right <= 375.5, 'the box is inside the screen: ' + JSON.stringify(s.box));
      assert.ok(s.box.scrollW > s.box.clientW, 'the drawing scrolls in its own box');
      const anchor = s.nodes.find(n => n.key === A);
      assert.ok(anchor.left >= s.box.left - 0.5 && anchor.right <= s.box.right + 0.5, 'the observer is in view');
      // Scrolling the box moves the box, never the page.
      await page.locator('[data-testid="obs-relays-graph-box"]').evaluate(e => { e.scrollLeft = -e.scrollWidth; e.scrollLeft = 0; e.scrollBy(-400, 0); });
      assert.equal(await page.evaluate(() => window.scrollX), 0);
      await shot(page, '951-m3-375-' + scheme);
      await ctx.close();
    });
  }

  // F1 (PR review): a vertical swipe that starts on the drawing must move
  // the page on once the box has nothing left to scroll that way, while a
  // sideways swipe still never moves the page. Real touch events through
  // the browser's input pipeline (CDP Input.dispatchTouchEvent).
  for (const [label, routedResp] of [['the real answer', null], ['60 repeaters', tall60()]]) {
    await step('375x560 touch, ' + label + ': a vertical swipe on the drawing scrolls the page on, a sideways one never does', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      if (routedResp) {
        await page.route('**/api/observers/*/relays*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(routedResp) }));
      }
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A + '?section=relays&relaysGraph=1', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('svg.obs-relays-graph-svg', { timeout: 20000 });
      const cdp = await ctx.newCDPSession(page);
      // place: the box near the top of the screen, so a swipe on it has page left to scroll.
      await page.evaluate(() => {
        const box = document.querySelector('[data-testid="obs-relays-graph-box"]');
        const nav = document.querySelector('.top-nav');
        window.scrollBy(0, box.getBoundingClientRect().top - (nav ? nav.getBoundingClientRect().bottom : 0) - 20);
      });
      // where: a point on the box's visible part, and the scroll positions.
      const where = () => page.evaluate(() => {
        const box = document.querySelector('[data-testid="obs-relays-graph-box"]');
        const nav = document.querySelector('.top-nav');
        const bar = document.querySelector('.bottom-nav');
        const r = box.getBoundingClientRect();
        const top = Math.max(r.top, nav ? nav.getBoundingClientRect().bottom : 0);
        const bottom = Math.min(r.bottom, bar && bar.getClientRects().length ? bar.getBoundingClientRect().top : innerHeight);
        const x = r.left + r.width / 2, y = (top + bottom) / 2;
        const hit = bottom - top > 40 ? document.elementFromPoint(x, y) : null;
        return { x, y, visible: bottom - top, onBox: !!hit && box.contains(hit), scrollY: window.scrollY, scrollX: window.scrollX,
          room: document.documentElement.scrollHeight - innerHeight - window.scrollY, pageWidth: document.documentElement.scrollWidth,
          boxTop: box.scrollTop, boxMaxTop: box.scrollHeight - box.clientHeight, boxLeft: box.scrollLeft };
      });
      // swipe: a finger from p moved by (dx, dy) in 16 steps, as raw touch
      // events (headless Chromium ignores a synthesized touch scroll
      // gesture), then wait until the scroll (and any fling) has stopped.
      const swipe = async (p, dx, dy) => {
        const pt = (i) => [{ x: Math.round(p.x + dx * i / 16), y: Math.round(p.y + dy * i / 16) }];
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(0) });
        for (let i = 1; i <= 16; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(i) });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const pos = () => page.evaluate(() => { const b = document.querySelector('[data-testid="obs-relays-graph-box"]'); return [scrollX, scrollY, b.scrollLeft, b.scrollTop].join(); });
        for (let last = '', i = 0; i < 30; i++) {
          await page.waitForTimeout(100);
          const now = await pos();
          if (now === last) break;
          last = now;
        }
      };

      const before = await where();
      assert.ok(before.onBox, 'the swipe starts on the drawing: ' + JSON.stringify(before));
      assert.ok(before.room > 200, 'the page has room to scroll below the drawing: ' + JSON.stringify(before));
      if (routedResp) assert.ok(before.boxMaxTop > 0, 'the 60-repeater box scrolls vertically: ' + JSON.stringify(before));
      // Swipes up (the content goes up), each starting on the drawing,
      // until the page has moved on or the drawing has left the screen.
      let s = before;
      const swipes = [];
      for (let i = 0; i < 5 && s.onBox && s.scrollY - before.scrollY <= 100; i++) {
        await swipe(s, 0, -160);
        s = await where();
        swipes.push({ scrollY: s.scrollY, boxTop: s.boxTop });
      }
      const trace = JSON.stringify({ before, swipes });
      assert.ok(s.scrollY - before.scrollY > 100, 'the page did not scroll on: ' + trace);
      if (routedResp) assert.ok(s.boxTop >= before.boxMaxTop - 1, 'the box scrolled to its end first: ' + trace);
      assert.equal(s.scrollX, 0, 'the page scrolled sideways');

      // A sideways swipe on the box moves the box, never the page, even past its end.
      const side = await where();
      assert.ok(side.onBox, 'the sideways swipe starts on the drawing: ' + JSON.stringify(side));
      for (let i = 0; i < 3; i++) await swipe(side, 250, 0);
      const end = await where();
      assert.ok(end.boxLeft < side.boxLeft - 50, 'the box scrolled sideways: ' + JSON.stringify([side, end]));
      assert.equal(end.scrollX, 0, 'the page scrolled sideways');
      assert.ok(end.pageWidth <= 375, 'the page is wider than the screen: ' + end.pageWidth);
      console.log('    box scrollTop ' + before.boxTop + ' → ' + s.boxTop + ', page scrollY ' + before.scrollY + ' → ' + s.scrollY
        + ' (' + swipes.length + ' swipes); sideways: box scrollLeft ' + side.boxLeft + ' → ' + end.boxLeft + ', page scrollX ' + end.scrollX);
      await ctx.close();
    });
  }

  for (const [w, h] of [[1280, 800], [375, 560]]) {
    await step(w + 'x' + h + ' node page card: the node on the right, its links leave it', async () => {
      const touch = w < 600;
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
      const page = await ctx.newPage();
      await page.route('**/api/nodes/' + G2 + '/relays*', (route) => {
        const body = JSON.parse(JSON.stringify(apiNode));
        body.totals.packets = Math.max(60, body.totals.packets);
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      await page.goto(BASE + '/?r=' + Date.now() + '#/nodes/' + G2 + '?section=relays', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#node-relays [data-testid="obs-relays-graph-toggle"]', { timeout: 20000 });
      const toggle = page.locator('#node-relays [data-testid="obs-relays-graph-toggle"]');
      await toggle.scrollIntoViewIfNeeded();
      if (touch) await toggle.tap(); else await toggle.click();
      await page.waitForSelector('#node-relays svg.obs-relays-graph-svg');
      const s = await graphState(page, '#node-relays');
      assert.equal(s.edges, apiNode.edges.length);
      const anchor = s.nodes.find(n => n.key === G2);
      assert.ok(anchor && anchor.cls.includes('obs-relays-graph-anchor'), 'the node is drawn');
      s.nodes.forEach(n => { if (n.key !== G2) assert.ok(n.x < anchor.x, n.key + ' right of the node'); });
      const fromNode = apiNode.edges.filter(e => e.from === G2).length;
      assert.equal(s.links.filter(l => l.startsWith('this node → ')).length, fromNode);
      assert.ok(s.pageWidth <= w, 'the page scrolls sideways: ' + s.pageWidth);
      assert.match(s.hash, /section=relays/);
      assert.match(s.hash, /relaysGraph=1/);
      await shot(page, '951-m3-node-' + w);
      await ctx.close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
