'use strict';
/* #2118 — ten small faults a visitor sees on a phone.
 *
 * Phone: 375x560 with touch. Computer: 1280x800, where only the colours of
 * the packet actions (3), the Roles bar track (5) and the heading frame (10)
 * may change.
 *
 *   1  Node page: a long Configured scope with no spaces wraps; the table
 *      fits the screen. On a computer it stays on one line.
 *   2  Analytics opened on a tab far to the right: that tab is in view.
 *   3  Packet actions (View Path, View route on map, Trace, Replay) reach
 *      4.5:1 in light and dark.
 *   4  Packet sheet: a long hop name without spaces stays inside the sheet.
 *   5  Roles, dark: the empty part of a bar is the .roles-bar track colour (PR 2138), not white.
 *   6  New Nodes: an area badge does not break inside a word.
 *   7  Nodes: the four count pills are not 48 px tap targets.
 *   8  Packets, filters open: the time and sort selects show their text, and
 *      the panel is at most one row taller than master's (see PANEL_MAX).
 *      From 601 px (touch, still under the 640 px phone layout) the bar is
 *      laid out as on master.
 *   9  Regions: the period select shows "Last 24 hours" in full.
 *  10  A page opened from a link: the heading has focus but no frame; after
 *      a key press the next page's heading shows the frame.
 *
 * Data: the E2E fixture. The node (1) gets its scope and the new nodes (6)
 * their areas from a routed answer; the hop name (4) is set on the rendered
 * links, because no fixture node has a long name without spaces.
 */
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { waitForAnimations } = require('./tests/wait-for-animations');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const NODE = '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9';
const PACKET = 'd9027dcf09033634';
const SCOPE = '#eu,#dk,#dkhovedstaden,#dksjaelland,#dksyddanmark,#dkmidtjylland,#dknordjylland,#dkbornholm,#copenhagen';
const LONG_HOP = 'PiedmontAvenueRooftopRepeater2';

async function open(browser, width, height, theme) {
  const phone = width < 800;
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone, serviceWorkers: 'block' });
  await ctx.addInitScript((t) => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  await ctx.route((url) => url.pathname === `/api/nodes/${NODE}`, async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    (json.node || json).configured_scope = SCOPE;
    await route.fulfill({ response: res, json });
  });
  await ctx.route(`${BASE}/api/analytics/new-nodes*`, async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    (json.newNodes || []).forEach((n) => { n.areas = ['Hovedstaden', 'Nordsjælland', 'Storkøbenhavn']; });
    await route.fulfill({ response: res, json });
  });
  return { ctx, phone };
}

// WCAG contrast of an element's text on what is painted behind it: its own
// translucent fill laid over the first opaque ancestor background.
function contrastIn(page, selector) {
  return page.$$eval(selector, (els) => els.filter((e) => e.offsetParent).map((el) => {
    const rgba = (s) => { const m = s.match(/[\d.]+/g).map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
    const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c.a > 0) layers.push(c);
      if (c.a === 1) break;
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
    const fg = over(rgba(getComputedStyle(el).color), bg);
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return { text: el.textContent.trim(), ratio: (hi + 0.05) / (lo + 0.05) };
  }));
}

// Is a select wide enough for its chosen option's text (padding and the
// arrow, about 20 px, taken off)?
function selectFits(page, selector) {
  return page.$eval(selector, (s) => {
    const cs = getComputedStyle(s);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = cs.font;
    const text = s.options[s.selectedIndex].text;
    const need = ctx.measureText(text).width;
    const room = s.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 20;
    const r = s.getBoundingClientRect();
    return { text, need: Math.round(need), room: Math.round(room), inside: r.left >= 0 && r.right <= innerWidth + 0.5 };
  });
}

async function nodeScope(page, phone) {
  await page.goto(`${BASE}/#/nodes/${NODE}`);
  await page.locator('#row-configured-scope code').waitFor();
  const m = await page.evaluate(() => {
    const code = document.querySelector('#row-configured-scope code');
    const table = code.closest('table');
    return { table: table.getBoundingClientRect().width, doc: document.documentElement.scrollWidth, win: innerWidth, lines: code.getClientRects().length };
  });
  assert.ok(m.table <= m.win, `1: Configured scope table ${m.table}px on a ${m.win}px screen`);
  assert.ok(m.doc <= m.win, `1: page ${m.doc}px wide on a ${m.win}px screen`);
  if (!phone) assert.equal(m.lines, 1, '1: on a computer the scope stays on one line');
}

async function farTab(page, phone) {
  await page.goto(`${BASE}/#/analytics?tab=power`);
  await page.locator('#analyticsTabs .tab-btn.active[data-tab="power"]').waitFor();
  const m = await page.evaluate(() => {
    const bar = document.getElementById('analyticsTabs');
    const b = bar.querySelector('.tab-btn.active').getBoundingClientRect(), r = bar.getBoundingClientRect();
    return { inView: b.left >= r.left - 0.5 && b.right <= r.right + 0.5, scrollLeft: bar.scrollLeft };
  });
  assert.ok(m.inView, '2: the chosen tab (Power cut) is out of view in the tab bar');
  if (!phone) assert.equal(m.scrollLeft, 0, '2: the computer tab bar wraps and never scrolls');
}

async function packetSheet(page, phone, theme) {
  await page.goto(`${BASE}/#/packets/${PACKET}`);
  await page.locator('.replay-live-btn').first().waitFor();
  const ratios = await contrastIn(page, '.detail-actions > .detail-map-link, .detail-actions > .replay-live-btn');
  assert.ok(ratios.length >= 3, '3: packet actions not found: ' + JSON.stringify(ratios));
  for (const r of ratios) assert.ok(r.ratio >= 4.5, `3: ${theme} "${r.text}" is ${r.ratio.toFixed(2)}:1`);
  if (!phone) return;
  const m = await page.evaluate((name) => {
    const sheet = document.querySelector('.mobile-detail-sheet');
    const hops = sheet.querySelector('.detail-path-hops');
    // Arrows join the hops with no space, so hop names without spaces make
    // one long unbreakable run ("Hills→PiedmontAvenue…→6C→EF→Homestead").
    hops.querySelectorAll(':scope > a.hop-link').forEach((a) => { a.textContent = name; });
    const content = sheet.querySelector('.mobile-sheet-content') || sheet;
    return { right: hops.getBoundingClientRect().right, win: innerWidth, scroll: content.scrollWidth, client: content.clientWidth };
  }, LONG_HOP);
  assert.ok(m.right <= m.win + 0.5, `4: the path ends at ${m.right}px on a ${m.win}px screen`);
  assert.ok(m.scroll <= m.client + 1, `4: the sheet scrolls sideways (${m.scroll} > ${m.client})`);
}

async function rolesTrack(page) {
  await page.goto(`${BASE}/#/analytics?tab=roles`);
  await page.locator('tr[data-role]').first().waitFor();
  const m = await page.evaluate(() => {
    const track = document.querySelector('tr[data-role] td:nth-child(4) > div');
    const probe = document.createElement('div');
    probe.style.background = 'color-mix(in srgb, var(--text) 15%, var(--surface-0))';
    document.body.appendChild(probe);
    const expected = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { track: getComputedStyle(track).backgroundColor, expected };
  });
  assert.equal(m.track, m.expected, '5: the empty part of a Roles bar is not the .roles-bar track colour');
}

async function areaBadges(page) {
  await page.goto(`${BASE}/#/tools/new-nodes`);
  await page.locator('td.col-scope-list .badge-region').first().waitFor();
  const m = await page.$$eval('td.col-scope-list .badge-region', (els) => els.slice(0, 6).map((e) => {
    const line = parseFloat(getComputedStyle(e).lineHeight) || parseFloat(getComputedStyle(e).fontSize) * 1.3;
    return { text: e.textContent, height: e.getBoundingClientRect().height, line };
  }));
  for (const b of m) assert.ok(b.height < b.line * 2, `6: the area badge "${b.text}" is ${b.height}px tall (broken inside the word)`);
}

async function countPills(page, phone) {
  await page.goto(`${BASE}/#/nodes`);
  await page.locator('#nodeCounts .node-count-pill').first().waitFor();
  const heights = await page.$$eval('#nodeCounts .node-count-pill', (els) => els.map((e) => e.getBoundingClientRect().height));
  assert.equal(heights.length, 4);
  for (const h of heights) assert.ok(h < 30, `7: a count pill is ${h}px tall (${phone ? 'phone' : 'computer'})`);
}

async function packetFilters(page) {
  await page.goto(`${BASE}/#/packets`);
  await page.locator('#pktFilters').waitFor({ state: 'attached' });
  await page.locator('button:visible', { hasText: /^Filters/ }).first().tap();
  await page.locator('#pktFilters.filters-expanded').waitFor();
  for (const sel of ['#fTimeWindow', '#fObsSort']) {
    const f = await selectFits(page, sel);
    assert.ok(f.inside, `8: ${sel} runs past the screen edge`);
    assert.ok(f.room >= f.need, `8: ${sel} "${f.text}" needs ${f.need}px, has ${f.room}px`);
  }
}

// Master's open panel is 382 px at 375, 390 and 360 wide. One more row is
// 54 px, so 436 is the most the wrapped selects may cost; a phone must still
// show packets under the open panel.
const PANEL_MAX = 436;

async function filterPanelHeight(page) {
  await packetFilters(page);
  const h = await page.$eval('#pktFilters', (e) => Math.round(e.getBoundingClientRect().height));
  assert.ok(h <= PANEL_MAX, `8: the open filter panel is ${h}px tall, at most ${PANEL_MAX}px`);
  const rows = await page.$$eval('.filter-group-quick input', (els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  assert.equal(new Set(rows).size, 1, '8: "Packet hash…" and "Node name…" must share a row');
}

// 8, 601-640 px: the fix is for phones; here the bar keeps master's rules.
// The filter expression group wraps (Saved sits below the input), the
// select groups do not wrap and the selects do not grow.
async function filterBarAsBefore(page) {
  await page.goto(`${BASE}/#/packets`);
  await page.locator('#pktFilters').waitFor({ state: 'attached' });
  await page.locator('#filterToggleBtn').tap();
  await page.locator('#pktFilters.filters-expanded').waitFor();
  const st = await page.evaluate(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel));
    return {
      expr: cs('.pkt-filter-expr').flexWrap,
      toggles: cs('.filter-group-toggles').flexWrap,
      sort: cs('.filter-group-sort').flexWrap,
      grow: ['#fTimeWindow', '#fObsSort', '#fChannel'].map((id) => cs(id).flexGrow),
    };
  });
  assert.deepEqual(st, { expr: 'wrap', toggles: 'nowrap', sort: 'nowrap', grow: ['0', '0', '0'] },
    '8: from 601 px the filter bar must be laid out as before');
}

async function regionsPeriod(page) {
  await page.goto(`${BASE}/#/regions`);
  const sel = 'select[aria-label="Region period"]';
  await page.locator(sel).waitFor();
  await page.selectOption(sel, '24h');
  const f = await selectFits(page, sel);
  assert.equal(f.text, 'Last 24 hours');
  assert.ok(f.inside, '9: the period select runs past the screen edge');
  assert.ok(f.room >= f.need, `9: "${f.text}" needs ${f.need}px, has ${f.room}px`);
}

async function headingFrame(page) {
  await page.goto(`${BASE}/#/analytics`);
  await page.waitForFunction(() => /^H[1-3]$/.test(document.activeElement.tagName));
  const quiet = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
  assert.equal(quiet, 'none', '10: the heading of a page opened from a link shows a focus frame');
  await page.keyboard.press('Tab');
  await page.evaluate(() => { location.hash = '#/tools/new-nodes'; });
  await page.waitForFunction(() => /^H[1-3]$/.test(document.activeElement.tagName) && /New Nodes/.test(document.activeElement.textContent));
  const kb = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
  assert.notEqual(kb, 'none', '10: after a key press the next heading must show the focus frame');
}

// F1 (review): tabs that appear late (DAGI, Owners, Automatic senders) move
// the chosen tab; it must end up in view, at the three common phone widths.
const tabState = (page) => page.evaluate(() => {
  const bar = document.getElementById('analyticsTabs');
  const a = bar.querySelector('.tab-btn.active');
  const b = a.getBoundingClientRect(), r = bar.getBoundingClientRect();
  return { tab: a.dataset.tab, hidden: a.hidden, sl: Math.round(bar.scrollLeft), inView: !a.hidden && b.left >= r.left - 0.5 && b.right <= r.right + 0.5 };
});
async function stubLateTabs(page, delay) {
  await page.route('**/api/config/client*', async (route) => {
    const res = await route.fetch(); const json = await res.json();
    json.automaticSenders = true;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    await route.fulfill({ response: res, json });
  });
  await page.route('**/api/account/config*', (route) => route.fulfill({ json: { enabled: true } }));
}
async function lateTabs(page) {
  await stubLateTabs(page, 0);
  for (const tab of ['dagi-areas', 'automatic-senders', 'owners', 'prefix-tool']) {
    await page.goto(`${BASE}/#/analytics?tab=${tab}`);
    await page.locator(`#analyticsTabs .tab-btn.active[data-tab="${tab}"]`).waitFor({ state: 'attached' });
    await page.waitForFunction((t) => !document.querySelector(`#analyticsTabs [data-tab="${t}"]`).hidden, tab);
    await page.waitForTimeout(400);
    const s = await tabState(page);
    assert.ok(s.inView, `F1: linked tab "${tab}" is out of view (scrollLeft ${s.sl})`);
  }
}
// The bar must not move under a visitor who scrolled it or chose a tab.
async function lateTabsLeftAlone(page) {
  await stubLateTabs(page, 1200);
  await page.goto(`${BASE}/#/analytics?tab=power`);
  await page.locator('#analyticsTabs .tab-btn.active[data-tab="power"]').waitFor();
  const before = await tabState(page);
  await page.evaluate(() => {
    const bar = document.getElementById('analyticsTabs');
    bar.dispatchEvent(new Event('touchstart', { bubbles: true }));
    bar.scrollLeft = 40;
  });
  await page.waitForFunction(() => !document.querySelector('#analyticsTabs [data-tab="automatic-senders"]').hidden, null, { timeout: 8000 });
  await page.waitForTimeout(300);
  assert.equal((await tabState(page)).sl, 40, `F1: the bar moved after the visitor scrolled it (was ${before.sl})`);
}

// F2 (review): a key press gives a quiet heading its frame; F6: one listener
// for the route focus, none added per navigation.
async function headingKey(page) {
  await page.addInitScript(() => {
    window.__blurRegs = 0;
    const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type) {
      if (type === 'blur' && this.getAttribute && this.getAttribute('tabindex') === '-1') window.__blurRegs++;
      return add.apply(this, arguments);
    };
  });
  await page.goto(`${BASE}/#/analytics`);
  await page.waitForFunction(() => /^H[1-3]$/.test(document.activeElement.tagName));
  assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'none', 'F2: a linked page starts without a frame');
  await page.keyboard.press('ArrowDown');
  const after = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
  assert.notEqual(after, 'none', 'F2: after a key press the focused heading shows the frame');
  for (const h of ['#/nodes', '#/packets', '#/nodes', '#/packets']) {
    await page.evaluate((x) => { location.hash = x; }, h);
    await page.waitForTimeout(250);
  }
  assert.equal(await page.evaluate(() => window.__blurRegs), 0, 'F6: route focus adds a blur listener per navigation');
}

// F3 (review): Amber Text is a customizer entry, like Purple Text.
async function amberCustom(page) {
  await page.addInitScript(() => localStorage.setItem('cs-theme-overrides', JSON.stringify({ theme: { statusAmberText: '#112233' } })));
  await page.goto(`${BASE}/#/packets/${PACKET}`);
  await page.locator('.detail-map-link').first().waitFor();
  await page.waitForTimeout(500);
  const c = await page.$eval('.detail-map-link', (e) => getComputedStyle(e).color);
  assert.equal(c, 'rgb(17, 34, 51)', 'F3: a customised Amber Text does not reach View Path');
  const src = await (await page.request.get(`${BASE}/customize-v2.js`)).text();
  assert.match(src, /statusAmberText: 'Amber Text'/, 'F3: Amber Text has no label');
}

// F4 (review): at 320 px the sort select still shows its longest option.
async function sortAt320(page) {
  await page.goto(`${BASE}/#/packets`);
  await page.locator('#pktFilters').waitFor({ state: 'attached' });
  await page.locator('button:visible', { hasText: /^Filters/ }).first().tap();
  await page.locator('#pktFilters.filters-expanded').waitFor();
  const bad = await page.$eval('#fObsSort', (s) => {
    const cs = getComputedStyle(s), cv = document.createElement('canvas').getContext('2d');
    cv.font = cs.font;
    const room = s.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 20;
    return [...s.options].filter((o) => cv.measureText(o.text).width > room).map((o) => o.text);
  });
  assert.deepEqual(bad, [], 'F4: sort options cut off at 320 px: ' + bad.join(' | '));
}

// F5 (review): the wait for animations ends, with a message, when one never does.
async function boundedWait(page) {
  await page.setContent('<style>@keyframes zz{to{opacity:.5}} body{animation:zz 1s paused}</style><p>x</p>');
  const t0 = Date.now();
  const guard = new Promise((_, rej) => setTimeout(() => rej(new Error('F5: the wait is not bounded')), 8000));
  await assert.rejects(() => Promise.race([waitForAnimations(page, 600), guard]), /animations still running after 600 ms: zz/);
  assert.ok(Date.now() - t0 < 5000, 'F5: the wait is not bounded');
  await page.setContent('<style>@keyframes zz{to{opacity:.5}} body{animation:zz 200ms}</style><p>x</p>');
  await waitForAnimations(page, 3000);
}

// Each check gets its own page: a hash-only goto would keep the document,
// and with it the last input (a tap) that decides the focus frame (10).
async function run(browser, width, height, theme, checks) {
  const { ctx, phone } = await open(browser, width, height, theme);
  const failures = [];
  try {
    for (const check of checks) {
      const page = await ctx.newPage();
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const where = `${width}x${height} ${theme} ${check.name}`;
      try { await check(page, phone, theme); } catch (e) { failures.push(`${where}: ${e.message.split('\n')[0]}`); }
      if (errors.length) failures.push(`${where}: page errors ${JSON.stringify(errors)}`);
      await page.close();
    }
  } finally { await ctx.close(); }
  return failures;
}

(async () => {
  const browser = await chromium.launch({ args: ['--disable-background-networking'] });
  const failures = [];
  try {
    failures.push(...await run(browser, 375, 560, 'light', [nodeScope, farTab, packetSheet, areaBadges, countPills, packetFilters, regionsPeriod, headingFrame]));
    for (const [w, h] of [[375, 667], [390, 844], [360, 640]]) failures.push(...await run(browser, w, h, 'light', [filterPanelHeight]));
    for (const [w, h] of [[360, 640], [375, 560], [390, 844]]) failures.push(...await run(browser, w, h, 'light', [lateTabs, lateTabsLeftAlone]));
    failures.push(...await run(browser, 375, 560, 'light', [headingKey, amberCustom, boundedWait]));
    failures.push(...await run(browser, 320, 700, 'light', [sortAt320]));
    for (const w of [601, 640]) failures.push(...await run(browser, w, 560, 'light', [filterBarAsBefore]));
    failures.push(...await run(browser, 375, 560, 'dark', [packetSheet, rolesTrack]));
    failures.push(...await run(browser, 1280, 800, 'light', [nodeScope, farTab, packetSheet, countPills, headingFrame]));
    failures.push(...await run(browser, 1280, 800, 'dark', [packetSheet, rolesTrack]));
  } finally { await browser.close(); }
  if (failures.length) {
    console.error(failures.map((f) => '  FAIL ' + f).join('\n'));
    throw new Error(`#2118: ${failures.length} check(s) failed`);
  }
  console.log('#2118 phone faults: all checks passed');
})().catch((err) => { console.error(err.message || err); process.exitCode = 1; });
