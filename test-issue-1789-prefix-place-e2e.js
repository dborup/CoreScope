#!/usr/bin/env node
/**
 * #1789 — Prefix Tool: check and generate a prefix by place.
 *
 * Browser suite against a running server (BASE_URL). The node list and the
 * neighbour graph are answered by Playwright routes with a fixed set, so
 * every number is known:
 *
 *   the place  "Place Home" (companion) at 56.0, 10.0
 *   AA…        repeater  11 km away                       -> in reach (distance)
 *   BB…        repeater 333 km away                       -> outside reach
 *   CC…        repeater, no position                      -> not judged
 *   DD…        repeater 278 km away, 2 hops in the graph  -> in reach (neighbours)
 *   01…FE      one filler repeater per other first byte, 1 km away
 *   graph      Place–X, X–DD (X a companion); an ambiguous Place–prefix:bb
 *
 * So with the place and a 50 km reach only BB is a free first byte near
 * the place (1 of 254), and none is free across the network (0 of 254).
 *
 * Cases, at 1280x800 (mouse, keyboard) and 375x560 (touch, real taps), light
 * and dark:
 *   1. no place: the tool answers as before, no graph request;
 *   2. picking the node: near= in the address, one graph request, no search
 *      request; the summary; check BB/DD/CC/AA show which rule counted;
 *   3. ACCEPTANCE: 1-byte generate offers BB, with its far holder listed;
 *   4. the reach (Enter) is in the address and changes the answer;
 *   5. a point from the address is rounded and sent to no server;
 *   6. clear; an unknown near key is "not in this list";
 *   7. the region filter alone and with a place;
 *   8. phone: real taps, no sideways scroll, 44 px targets.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1789-prefix-place-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function key(prefix, fill) { return (prefix + (fill || '0').repeat(64)).slice(0, 64).toLowerCase(); }
const PLACE = key('5a', '1');
const NOPOS_PLACE = key('5b', '1');
const LONELY = key('5c', '1'); // a repeater with no position, heard by DD
const X = key('ee', '2');
const AA = key('aa', '3'), BB = key('bb', '3'), CC = key('cc', '3'), DD = key('dd', '3');
const ts = new Date().toISOString();
function node(pk, name, role, lat, lon) {
  return { public_key: pk, name, role, lat, lon, last_seen: ts, last_heard: ts, hash_size: 1 };
}
const NODES = [
  node(PLACE, 'Place Home', 'companion', 56.0, 10.0),
  node(NOPOS_PLACE, 'Unplaced Spot', 'companion', null, null),
  node(LONELY, 'Lonely Repeater', 'repeater', null, null),
  node(X, 'Middle Companion', 'companion', 57.0, 10.0),
  node(AA, 'Near AA', 'repeater', 56.1, 10.0),
  node(BB, 'Far BB', 'repeater', 59.0, 10.0),
  node(CC, 'Nopos CC', 'repeater', null, null),
  node(DD, 'Hop DD', 'repeater', 58.5, 10.0),
];
for (let i = 1; i < 255; i++) {
  const p = i.toString(16).padStart(2, '0');
  if (['aa', 'bb', 'cc', 'dd'].includes(p)) continue;
  NODES.push(node(key(p, '9'), 'Filler ' + p.toUpperCase(), 'repeater', 56.009, 10.0));
}
const REPEATERS = NODES.filter(n => n.role === 'repeater').length;
// region=SFO: the place, AA and BB only.
const REGION_NODES = NODES.filter(n => [PLACE, AA, BB].includes(n.public_key));
const GRAPH = {
  nodes: [],
  edges: [
    { source: PLACE, target: X, weight: 9, score: 1, bidirectional: true, avg_snr: null, ambiguous: false },
    { source: X, target: DD, weight: 9, score: 1, bidirectional: true, avg_snr: null, ambiguous: false },
    { source: PLACE, target: 'prefix:bb', weight: 9, score: 1, bidirectional: true, avg_snr: null, ambiguous: true },
    { source: NOPOS_PLACE, target: AA, weight: 9, score: 1, bidirectional: true, avg_snr: null, ambiguous: false },
    { source: LONELY, target: DD, weight: 9, score: 1, bidirectional: true, avg_snr: null, ambiguous: false },
  ],
  stats: { total_nodes: 3, total_edges: 3, ambiguous_edges: 1, avg_cluster_size: 1, rejected_edges_geo_far: 0 },
};

async function newPage(browser, { phone, dark }) {
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
    : { viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(t => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, dark ? 'dark' : 'light');
  const page = await ctx.newPage();
  const log = { graph: 0, search: 0, all: [], errors: [], graphFail: false, nodesFail: false };
  page.on('pageerror', e => log.errors.push(e.message));
  page.on('request', r => {
    const u = r.url();
    log.all.push(u);
    if (u.includes('/api/analytics/neighbor-graph')) log.graph++;
    if (u.includes('/api/nodes/search')) log.search++;
  });
  await page.route(/\/api\/nodes\?/, route => {
    if (log.nodesFail) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"test"}' });
    const u = new URL(route.request().url());
    const list = u.searchParams.get('region') ? REGION_NODES : NODES;
    const offset = Number(u.searchParams.get('offset') || 0), limit = Number(u.searchParams.get('limit') || 500);
    route.fulfill({ contentType: 'application/json', body: JSON.stringify({ nodes: list.slice(offset, offset + limit), total: list.length, counts: {}, limit }) });
  });
  await page.route(/\/api\/analytics\/neighbor-graph/, route => log.graphFail
    ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"test"}' })
    : route.fulfill({ contentType: 'application/json', body: JSON.stringify(GRAPH) }));
  return { page, ctx, log };
}

async function open(page, query) {
  // A real load each time: a hash-only goto would keep the page's API cache.
  await page.goto('about:blank');
  await page.goto(BASE + '/#/analytics?tab=prefix-tool' + (query || ''), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#ptPlaceStatus p', { timeout: 20000 });
}
function hashParams(page) { return new URLSearchParams(new URL(page.url()).hash.split('?')[1] || ''); }
async function check(page, prefix, tap) {
  await page.fill('#ptPrefixInput', prefix);
  if (tap) await page.tap('#ptCheckBtn'); else await page.click('#ptCheckBtn');
  await page.waitForFunction(p => document.getElementById('ptCheckerResults').dataset.checked === p
    && document.getElementById('ptCheckerResults').childElementCount > 0, prefix);
}
async function freeCounts(page) {
  return page.evaluate(() => ({
    here: document.querySelector('[data-pt-free-here]')?.dataset.ptFreeHere,
    network: document.querySelector('[data-pt-free-network]')?.dataset.ptFreeNetwork,
    counts: document.querySelector('[data-pt-counts]')?.dataset.ptCounts,
    held: document.querySelector('[data-pt-held-unknown]')?.dataset.ptHeldUnknown,
    headline: document.querySelector('[data-pt-free-here]')?.textContent.replace(/\s+/g, ' ').trim(),
    place: document.getElementById('ptPlaceStatus').dataset.place,
  }));
}
// Text and background differ (theme vars resolve; nothing invisible).
async function readable(page, sel) {
  return page.evaluate(s => {
    const el = document.querySelector(s);
    const c = getComputedStyle(el).color;
    let n = el, bg = 'rgba(0, 0, 0, 0)';
    while (n && (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent')) { bg = getComputedStyle(n).backgroundColor; n = n.parentElement; }
    return { c, bg, ok: c !== bg };
  }, sel);
}

async function pickPlace(page, { phone, keyboard }) {
  if (keyboard) {
    await page.focus('#ptPlaceInput');
    await page.keyboard.type('Place');
    await page.waitForSelector('#ptPlaceDropdown .node-filter-option[data-key="' + PLACE + '"]');
    await page.keyboard.press('ArrowDown');
    // My Mesh is empty here, so the first option is the search hit.
    await page.keyboard.press('Enter');
  } else {
    if (phone) await page.tap('#ptPlaceInput'); else await page.click('#ptPlaceInput');
    await page.keyboard.type('Place');
    const opt = page.locator('#ptPlaceDropdown .node-filter-option[data-key="' + PLACE + '"]');
    await opt.waitFor();
    if (phone) await opt.tap(); else await opt.click();
  }
  await page.waitForFunction(() => document.getElementById('ptPlaceStatus').dataset.place === 'node'
    && !/Loading heard neighbours/.test(document.getElementById('ptPlaceStatus').textContent));
}

// #1863: a redraw (theme-refresh) of the tool, waited out until the new
// status has its neighbour graph and a generated result is drawn.
async function redraw(page) {
  await page.evaluate(() => {
    window.__ptStatus1863 = document.getElementById('ptPlaceStatus');
    window.dispatchEvent(new Event('theme-refresh'));
  });
  await page.waitForFunction(() => {
    const st = document.getElementById('ptPlaceStatus');
    return st && st !== window.__ptStatus1863 && st.querySelector('p') && !/loading/i.test(st.textContent)
      && document.getElementById('ptGenResult')?.childElementCount > 0;
  });
}
const placeGen = page => page.evaluate(() => document.querySelector('[data-pt-place-gen]')?.dataset.ptPlaceGen || null);

async function run(browser, mode) {
  const { phone, dark, keyboard } = mode;
  const tag = (phone ? '375x560 touch' : '1280x800' + (keyboard ? ' keyboard' : '')) + (dark ? ' dark' : ' light');
  console.log('\n=== ' + tag + ' ===');
  const { page, ctx, log } = await newPage(browser, mode);

  await step(tag + ': without a place the tool answers as today', async () => {
    await open(page);
    const st = await page.locator('#ptPlaceStatus').textContent();
    assert(/No place picked/.test(st), 'status: ' + st);
    const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    assert(theme === (dark ? 'dark' : 'light'), 'theme ' + theme);
    await check(page, 'AA', phone);
    const res = await page.locator('#ptCheckerResults').textContent();
    assert(/1 collision/.test(res) && /Near AA/.test(res), 'plain check: ' + res);
    assert(!(await page.locator('[data-pt-place-tier]').count()), 'no place tier without a place');
    await page.check('input[name="ptGenSize"][value="1"]');
    if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
    const gen = await page.locator('#ptGenResult').textContent();
    assert(/No collision-free 1-byte prefixes available/.test(gen), 'plain generate: ' + gen);
    assert(log.graph === 0, 'no graph request without a place, got ' + log.graph);
  });

  if (!phone && !keyboard) {
    await step(tag + ': a theme-refresh re-render keeps the typed place text and its focus (#1248)', async () => {
      await page.click('#ptPlaceInput');
      await page.keyboard.type('Pla');
      const old = await page.locator('#ptPlaceInput').elementHandle();
      await page.evaluate(() => window.dispatchEvent(new Event('theme-refresh')));
      await page.waitForFunction(e => !e.isConnected, old);
      await page.waitForSelector('#ptPlaceInput');
      const st = await page.evaluate(() => ({ v: document.getElementById('ptPlaceInput').value, f: document.activeElement && document.activeElement.id }));
      assert(st.v === 'Pla' && st.f === 'ptPlaceInput', JSON.stringify(st));
      await page.waitForSelector('#ptPlaceDropdown .node-filter-option[data-key="' + PLACE + '"]');
      await page.fill('#ptPlaceInput', '');
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
    });
  }

  await step(tag + ': picking a node puts it in the address; one graph request, no search request', async () => {
    await pickPlace(page, mode);
    const q = hashParams(page);
    assert(q.get('near') === PLACE, 'near=' + q.get('near'));
    assert(!q.has('at'), 'no at');
    assert(log.graph === 1, 'graph requests: ' + log.graph);
    assert(log.search === 0, 'search requests: ' + log.search);
    assert((await page.inputValue('#ptPlaceInput')) === 'Place Home', 'picker shows the name');
  });

  await step(tag + ': without reach= the reach is 50 km, under the site limit; the headline splits off the unjudged first bytes (#1807)', async () => {
    assert(!hashParams(page).has('reach'), 'no reach= yet');
    assert((await page.inputValue('#ptReachInput')) === '50', 'default reach ' + await page.inputValue('#ptReachInput'));
    const hint = (await page.locator('#ptReachHint').textContent()).replace(/\s+/g, ' ');
    assert(/^Default 50 km \(this site's hop distance limit is \d+ km\)\.$/.test(hint), 'hint: ' + hint);
    const rules = await page.locator('#ptPlaceStatus details.pt-place-how').textContent();
    assert(/within 50 km of it/.test(rules), 'rules: ' + rules);
    // In reach at 50 km: AA (11 km), the fillers (1 km), DD by neighbours.
    // CC (no position) holds a first byte nobody in reach does; LONELY's 5C
    // is held by a filler in reach too.
    const f = await freeCounts(page);
    assert(f.here === '1' && f.held === '1', JSON.stringify(f));
    assert(f.headline === '1 first byte free near here · 1 more is held only by repeaters with no known position', 'headline: ' + f.headline);
    const fits = await page.evaluate(() => { const el = document.querySelector('[data-pt-free-here]'); const b = el.getBoundingClientRect(); return b.right <= innerWidth + 0.5 && document.documentElement.scrollWidth <= innerWidth; });
    assert(fits, 'the headline fits the width');
  });

  await step(tag + ': the reach (Enter) is in the address; summary near here vs the network', async () => {
    // 40, not the 50 km default (#1807), so the address keeps it.
    await page.fill('#ptReachInput', '40');
    await page.focus('#ptReachInput');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /reach=40/.test(location.hash));
    const f = await freeCounts(page);
    assert(f.here === '1' && f.network === '0', JSON.stringify(f));
    const [r, far, unk] = f.counts.split(',').map(Number);
    assert(r + far + unk === REPEATERS, 'groups add up: ' + f.counts + ' vs ' + REPEATERS);
    assert(far === 1 && unk === 2, f.counts);
    const st = await page.locator('#ptPlaceStatus').textContent();
    assert(/not a radio calculation/.test(st), 'never a promise');
    // Round 2: the status is the two numbers and the radio line; the rest
    // sits in a closed "How it is judged".
    const how = page.locator('#ptPlaceStatus details.pt-place-how');
    assert(await how.count() === 1 && !(await how.evaluate(d => d.open)), 'How it is judged, closed');
    assert(await page.locator('#ptPlaceStatus details.pt-place-how [data-pt-counts]').count() === 1, 'counts inside the detail');
    assert(await page.isVisible('[data-pt-free-here]') && await page.isVisible('[data-pt-free-network]'), 'two numbers visible');
    assert(!(await page.isVisible('[data-pt-counts]')), 'counts hidden until opened');
    const intro = await page.locator('#ptGenIntro').textContent();
    assert(!/zero current collisions/.test(intro) && /within reach/.test(intro), 'generator intro with a place: ' + intro);
  });

  await step(tag + ': check by place shows which rule made a repeater count', async () => {
    // The check result shown is re-checked on a place change too.
    await check(page, 'BB', phone);
    let t = await page.locator('[data-pt-place-tier="1"]').textContent();
    assert(/Free near here/.test(t) && /Outside reach/.test(t) && /Far BB/.test(t) && /33\d km/.test(t), 'BB: ' + t);
    await check(page, 'DD', phone);
    assert(await page.locator('[data-pt-group="reach"] [data-pt-reason="neighbours"]').count() === 1, 'DD counted by neighbours');
    t = await page.locator('[data-pt-place-tier="1"]').textContent();
    assert(/heard neighbour, 2 hops/.test(t), 'DD: ' + t);
    await check(page, 'CC', phone);
    t = await page.locator('[data-pt-place-tier="1"]').textContent();
    assert(/No position known/.test(t) && !/Outside reach/.test(t), 'CC: ' + t);
    // Round 2: held only by a repeater with no known distance: not judged,
    // never the green "Free near here" (the generator treats it as taken).
    assert(await page.getAttribute('[data-pt-place-tier="1"]', 'data-pt-verdict') === 'unjudged', 'CC verdict');
    assert(/Not judged: 1 repeater with no known distance uses it/.test(t) && !/Free near here/.test(t), 'CC badge: ' + t);
    assert(!(await page.locator('[data-pt-place-tier="1"] [data-pt-badge] use[href$="#ph-check-circle"]').count()), 'no check mark');
    await check(page, 'AA', phone);
    assert(await page.locator('[data-pt-group="reach"] [data-pt-reason="distance"]').count() === 1, 'AA counted by distance');
    const rd = await readable(page, '[data-pt-place-tier="1"] code');
    assert(rd.ok, 'prefix readable: ' + JSON.stringify(rd));
  });

  await step(tag + ': ACCEPTANCE: 1-byte generate offers the prefix held only outside reach, far holder listed', async () => {
    await page.check('input[name="ptGenSize"][value="1"]');
    if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
    await page.waitForSelector('[data-pt-place-gen]');
    assert(await page.getAttribute('[data-pt-place-gen]', 'data-pt-place-gen') === 'BB', 'offered BB');
    const t = await page.locator('#ptGenResult').textContent();
    assert(/Also used outside reach/.test(t) && /Far BB/.test(t), 'far holder listed: ' + t);
    assert(/1 of 254 usable 1-byte prefixes are free near here/.test(t), t);
  });

  await step(tag + ': a shown generated prefix that is still free stays when the reach changes', async () => {
    await page.check('input[name="ptGenSize"][value="2"]');
    if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
    await page.waitForFunction(() => (document.querySelector('[data-pt-place-gen]')?.dataset.ptPlaceGen || '').length === 4);
    const before = await page.getAttribute('[data-pt-place-gen]', 'data-pt-place-gen');
    await page.fill('#ptReachInput', '60');
    await page.focus('#ptReachInput');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /reach=60/.test(location.hash));
    const after = await page.getAttribute('[data-pt-place-gen]', 'data-pt-place-gen');
    assert(before === after, 'kept ' + before + ', got ' + after);
    const said = await page.locator('#ptPlaceAnnounce').textContent();
    assert(/first bytes? free near here, 1 more held only by repeaters with no known position/.test(said), 'announce: ' + said);
    await page.check('input[name="ptGenSize"][value="1"]');
    if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
    await page.waitForFunction(() => document.querySelector('[data-pt-place-gen]')?.dataset.ptPlaceGen === 'BB');
  });

  await step(tag + ': a larger reach takes BB in, and the shown results follow', async () => {
    await page.fill('#ptReachInput', '400');
    await page.focus('#ptReachInput');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /reach=400/.test(location.hash));
    const f = await freeCounts(page);
    assert(f.here === '0', JSON.stringify(f));
    const gen = await page.locator('#ptGenResult').textContent();
    assert(/No 1-byte prefix is free of the repeaters within reach/.test(gen), gen);
    assert(/smaller reach/.test(gen), 'a smaller reach would help here (BB is in by distance): ' + gen);
    assert(log.graph === 1, 'the graph is asked once: ' + log.graph);
  });

  await step(tag + ': at the limit a row never contradicts its group (11.1 km outside a reach of 11)', async () => {
    await page.fill('#ptReachInput', '11');
    await page.focus('#ptReachInput');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /reach=11(&|$)/.test(location.hash));
    await check(page, 'AA', phone);
    const far = await page.locator('[data-pt-place-tier="1"] [data-pt-group="far"]').textContent();
    assert(/Near AA/.test(far) && /11\.1 km/.test(far) && !/· 11 km/.test(far), 'AA outside: ' + far);
    assert(await page.getAttribute('[data-pt-place-tier="1"]', 'data-pt-verdict') === 'free', 'AA free at reach 11');
    await page.fill('#ptReachInput', '12');
    await page.focus('#ptReachInput');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /reach=12(&|$)/.test(location.hash));
    assert(await page.locator('[data-pt-place-tier="1"] [data-pt-group="reach"] [data-pt-reason="distance"]').count() === 1, 'AA in at 12');
    await page.fill('#ptReachInput', '400');
    await page.focus('#ptReachInput');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /reach=400/.test(location.hash));
  });

  if (phone) {
    await step(tag + ': no sideways scroll; 44 px touch targets', async () => {
      const m = await page.evaluate(() => {
        const r = s => document.querySelector(s).getBoundingClientRect();
        return {
          sw: document.documentElement.scrollWidth, w: window.innerWidth,
          input: r('#ptPlaceInput').height, reach: r('#ptReachInput').height, clear: r('#ptPlaceClear').height,
        };
      });
      assert(m.sw <= m.w, 'scrollWidth ' + m.sw + ' > ' + m.w);
      assert(m.input >= 44 && m.reach >= 44 && m.clear >= 44, JSON.stringify(m));
      await page.locator('#ptPlace').screenshot({ path: '/dev/null' }).catch(() => {});
    });
  }

  await step(tag + ': clear returns to the tool without a place', async () => {
    if (phone) await page.tap('#ptPlaceClear');
    else if (keyboard) { await page.focus('#ptPlaceClear'); await page.keyboard.press('Enter'); }
    else await page.click('#ptPlaceClear');
    await page.waitForFunction(() => !/near=/.test(location.hash));
    if (keyboard) {
      const f = await page.evaluate(() => document.activeElement && document.activeElement.id);
      assert(f === 'ptReachInput', 'focus after clear: ' + f);
    }
    const st = await page.locator('#ptPlaceStatus').textContent();
    assert(/No place picked/.test(st), st);
    assert(!(await page.locator('[data-pt-place-tier]').count()), 'check back to the plain answer');
    assert(await page.isHidden('#ptPlaceClear'), 'clear hidden');
  });

  await step(tag + ': a point from the address is rounded and sent to no server', async () => {
    log.all.length = 0;
    const before = log.graph;
    await open(page, '&at=56.0001234,10.0004321&reach=50');
    await page.waitForFunction(() => /at=56\.000%2C10\.000|at=56\.000,10\.000/.test(location.hash));
    const f = await freeCounts(page);
    assert(f.place === 'point', JSON.stringify(f));
    // The point alone: DD is no longer in reach (no graph), so DD is free too.
    assert(f.here === '2', JSON.stringify(f));
    const st = await page.locator('#ptPlaceStatus').textContent();
    assert(/a point on the map \(56\.000, 10\.000\)/.test(st), st);
    assert(log.graph === before, 'no graph request for a point');
    const leak = log.all.filter(u => /56\.000|10\.000|56%2E|at=/.test(u.split('#')[0]));
    assert(!leak.length, 'the point reached a server: ' + leak.join(' '));
  });

  await step(tag + ': an unknown node key is not in this list; the tool checks every repeater', async () => {
    await open(page, '&near=' + key('77', 'f'));
    const st = await page.locator('#ptPlaceStatus').textContent();
    assert(/not in this list/.test(st), st);
    assert(!(await page.locator('[data-pt-free-here]').count()), 'no summary for a node not in the list');
  });

  await step(tag + ': a picked node with no position: heard neighbours only, the rest not judged', async () => {
    await open(page, '&near=' + NOPOS_PLACE + '&reach=50');
    await page.waitForSelector('[data-pt-free-here]');
    const f = await freeCounts(page);
    const [r, far, unk] = f.counts.split(',').map(Number);
    assert(r === 1 && far === 0 && unk === REPEATERS - 1, JSON.stringify(f));
    // #1807: AA (heard) is in reach; every other first byte is held only by
    // repeaters with no known distance (the place has no position).
    assert(f.here === '0' && f.held === '253', JSON.stringify(f));
    assert(f.headline === '0 first bytes free near here · 253 more are held only by repeaters with no known distance', 'headline: ' + f.headline);
    assert(await page.isDisabled('#ptReachInput'), 'reach input disabled: no distance can count');
    const st = await page.locator('#ptPlaceStatus').textContent();
    assert(/no position: only heard neighbours count/.test(st) && /not judged \(the picked node has no position/.test(st), st);
    await check(page, 'BB', phone);
    const t = await page.locator('[data-pt-place-tier="1"]').textContent();
    assert(/Not judged: the picked node has no position/.test(t) && !/No position known/.test(t), t);
    // Round 2: not "Free near here" for a prefix nobody judged.
    assert(await page.getAttribute('[data-pt-place-tier="1"]', 'data-pt-verdict') === 'unjudged', 'BB verdict, node without position');
    assert(!/Free near here/.test(t), 'BB badge: ' + t);
    // Round 2: no "smaller reach" when the reach field is off.
    await page.check('input[name="ptGenSize"][value="1"]');
    if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
    const gen = await page.locator('#ptGenResult').textContent();
    assert(/No 1-byte prefix is free/.test(gen) && !/smaller reach/.test(gen), 'empty generate, reach off: ' + gen);
  });

  await step(tag + ': a picked repeater with no position is the picked node, not an unheard neighbour of itself', async () => {
    await open(page, '&near=' + LONELY);
    await page.waitForSelector('[data-pt-free-here]');
    await check(page, '5C', phone);
    const reach = await page.locator('[data-pt-place-tier="1"] [data-pt-group="reach"]').textContent();
    assert(/Lonely Repeater/.test(reach) && /the picked node/.test(reach), 'picked repeater in reach as itself: ' + reach);
    const unk = await page.locator('[data-pt-place-tier="1"] [data-pt-group="unknown"]').textContent();
    assert(!/Lonely Repeater/.test(unk), 'not under not judged: ' + unk);
    assert(await page.getAttribute('[data-pt-place-tier="1"]', 'data-pt-verdict') === 'taken', '5C taken by the picked repeater');
  });

  await step(tag + ': a point in the address is rounded before the node list loads, also when it fails', async () => {
    log.nodesFail = true;
    try {
      await page.goto('about:blank');
      await page.goto(BASE + '/#/analytics?tab=prefix-tool&at=56.0001234,10.0004321', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#analyticsContent [role="alert"], [role="alert"]', { timeout: 20000 });
      const h = decodeURIComponent(new URL(page.url()).hash);
      assert(/at=56\.000,10\.000(&|$)/.test(h) && !/56\.0001234/.test(h), 'address after a failed load: ' + h);
    } finally { log.nodesFail = false; }
  });

  await step(tag + ': no position and no neighbour graph: nothing near it is judged', async () => {
    log.graphFail = true;
    try {
      await open(page, '&near=' + NOPOS_PLACE);
      await page.waitForFunction(() => /could not be loaded/.test(document.getElementById('ptPlaceStatus').textContent));
      assert(!(await page.locator('[data-pt-free-here]').count()), 'no summary');
      await check(page, 'AA', phone);
      assert(!(await page.locator('[data-pt-place-tier]').count()), 'check answers as without a place');
    } finally { log.graphFail = false; }
  });

  if (!dark) {
    // #1863: a node with no position is judged only once its neighbour
    // graph is in; a redraw puts back the same place prefix, not one drawn
    // for the whole network meanwhile and then rolled again.
    await step(tag + ': a redraw keeps the generated prefix of a picked node with no position (#1863)', async () => {
      await open(page, '&near=' + NOPOS_PLACE);
      await page.waitForSelector('[data-pt-free-here]');
      await page.check('input[name="ptGenSize"][value="2"]');
      if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
      await page.waitForFunction(() => (document.querySelector('[data-pt-place-gen]')?.dataset.ptPlaceGen || '').length === 4);
      const before = await placeGen(page);
      await redraw(page);
      const after = await placeGen(page);
      assert(after === before, 'the redraw changed the place prefix from ' + before + ' to ' + after);
    });

    // #1863: the result shown keeps the length it was generated for when
    // the graph arrives after a redraw, also when the radio shows another.
    await step(tag + ': after a redraw the graph keeps a result whose length differs from the radio (#1863)', async () => {
      await open(page, '&near=' + PLACE);
      await page.waitForSelector('[data-pt-free-here]');
      await page.check('input[name="ptGenSize"][value="1"]');
      if (phone) await page.tap('#ptGenBtn'); else await page.click('#ptGenBtn');
      await page.waitForFunction(() => document.querySelector('[data-pt-place-gen]')?.dataset.ptPlaceGen === 'BB');
      await page.check('input[name="ptGenSize"][value="2"]'); // chosen, not generated
      await redraw(page);
      const s = await page.evaluate(() => document.querySelector('input[name="ptGenSize"]:checked')?.value);
      assert(s === '2', 'the chosen length went back to ' + s);
      const after = await placeGen(page);
      assert(after === 'BB', 'the 1-byte result BB became ' + after);
    });
  }

  await step(tag + ': the region filter alone and with a place', async () => {
    await open(page, '&region=SFO');
    let st = await page.locator('#ptPlaceStatus').textContent();
    assert(/2 repeaters in region SFO/.test(st), 'region alone: ' + st);
    await open(page, '&region=SFO&near=' + PLACE + '&reach=50');
    await page.waitForFunction(() => !/Loading heard neighbours/.test(document.getElementById('ptPlaceStatus').textContent));
    const f = await freeCounts(page);
    assert(f.counts === '1,1,0', 'region + place counts: ' + JSON.stringify(f));
    assert(f.network === '252' && f.here === '253', JSON.stringify(f));
    assert(f.held === undefined && f.headline === '253 first bytes free near here', 'nothing unjudged: no second part: ' + JSON.stringify(f));
    await check(page, 'BB', phone);
    const t = await page.locator('[data-pt-place-tier="1"]').textContent();
    assert(/Free near here/.test(t) && /Far BB/.test(t), t);
  });

  await step(tag + ': no page errors', async () => {
    assert(!log.errors.length, log.errors.join(' | '));
  });
  await ctx.close();
}

// Round 2: on a phone, from a cold start by real taps, the Check input is
// on the first screen as on master (the place card sits under the
// generator), with and without a place in the address.
async function firstScreen(browser) {
  for (const [w, h] of [[375, 560], [360, 640]]) {
    for (const withPlace of [false, true]) {
      const tag = w + 'x' + h + ' cold' + (withPlace ? ' with a place' : '');
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      await page.route(/\/api\/nodes\?/, route => route.fulfill({ contentType: 'application/json',
        body: JSON.stringify({ nodes: NODES, total: NODES.length, counts: {}, limit: 500 }) }));
      await page.route(/\/api\/analytics\/neighbor-graph/, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(GRAPH) }));
      await step(tag + ': the Check input is on the first screen', async () => {
        await page.goto(BASE + '/#/analytics' + (withPlace ? '?near=' + PLACE : ''), { waitUntil: 'domcontentloaded' });
        const tab = page.locator('.tab-btn[data-tab="prefix-tool"]');
        await tab.waitFor({ timeout: 20000 });
        await tab.scrollIntoViewIfNeeded();
        await tab.tap();
        await page.waitForSelector('#ptPlaceStatus p, #ptPlaceStatus [data-pt-free-here]', { timeout: 20000 });
        const m = await page.evaluate(() => {
          const r = document.getElementById('ptPrefixInput').getBoundingClientRect();
          const nav = document.querySelector('[data-bottom-nav]');
          return { top: r.top, h: r.height, navTop: nav ? nav.getBoundingClientRect().top : innerHeight, sy: scrollY };
        });
        assert(m.sy === 0, 'page scrolled: ' + m.sy);
        assert(m.top + m.h / 2 <= m.navTop, 'Check input below the first screen: ' + JSON.stringify(m));
        const place = await page.evaluate(() => {
          const c = document.getElementById('ptPlace'), g = document.getElementById('ptGenerator');
          return !!(c && g && (g.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING));
        });
        assert(place, 'the place card follows the generator');
        if (withPlace) assert(new URLSearchParams(new URL(page.url()).hash.split('?')[1] || '').get('near') === PLACE, 'near kept');
      });
      await ctx.close();
    }
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox'],
  });
  try {
    await run(browser, { phone: false, dark: false });
    await run(browser, { phone: false, dark: true, keyboard: true });
    await run(browser, { phone: true, dark: false });
    await run(browser, { phone: true, dark: true });
    console.log('\n=== first screen on a phone (cold, real taps) ===');
    await firstScreen(browser);
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
