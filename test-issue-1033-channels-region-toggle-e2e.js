/**
 * E2E (#1033 item 4): on Channels the region dropdown's checkboxes toggle.
 *
 * Before the fix, unticking one region while all were selected selected ONLY
 * that region, and the menu closed after every click. Now, with the shared
 * RegionFilter in dropdown mode:
 *   - unticking a region keeps the others; each click ticks or unticks one;
 *   - the menu stays open between clicks;
 *   - the channel list is the server's answer for the selection;
 *   - the URL hash carries ?region= (removed again for all regions), and a
 *     reload with no saved selection restores it from the hash;
 *   - "Only this" selects one region.
 * At 1280x800 (mouse clicks) and 375x560 (touch, real taps), light and dark.
 * Plus one step each on Packets and Nodes: their dropdowns toggle the same
 * way and stay open. A selection saved in storage is in ?region= as soon as
 * Channels opens from the nav. On a 375x560 phone the Nodes and Packets menus
 * show all 6 regions above the bottom nav, in 44 px rows.
 * A change does not move the open menu: two quick taps at the spots
 * measured when it opened hit the rows they aimed at (Packets, Channels).
 *
 * The fixture has 4 regions (pill mode), so /api/config/regions is stubbed
 * with 6: the fixture's 4 observer IATAs, which the server filters on, plus
 * two that match no observer.
 *
 * Run: BASE_URL=http://localhost:13581 node test-issue-1033-channels-region-toggle-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SIX = {
  SJC: 'San Jose', SFO: 'San Francisco', OAK: 'Oakland',
  MRY: 'Monterey', SMF: 'Sacramento', LAX: 'Los Angeles',
};
const CODES = Object.keys(SIX);
const LS_KEY = 'meshcore-region-filter';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

async function stubRegions(page) {
  await page.route((url) => url.pathname === '/api/config/regions', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SIX) }));
}

// The region dropdown's visible state, read in the page.
function readControl(page, sel) {
  return page.evaluate((s) => {
    const c = document.querySelector(s);
    const menu = c && c.querySelector('.region-dropdown-menu');
    const trig = c && c.querySelector('.region-dropdown-trigger');
    if (!menu || !trig) return null;
    return {
      open: !menu.hidden,
      label: trig.textContent.replace('▾', '').trim(),
      checked: [...menu.querySelectorAll('input[data-region]')].filter((i) => i.checked).map((i) => i.dataset.region),
    };
  }, sel);
}

function hashRegion(page) {
  return page.evaluate(() => {
    const h = location.hash;
    const q = h.indexOf('?');
    if (q < 0) return null;
    return new URLSearchParams(h.slice(q + 1)).get('region');
  });
}

async function press(page, touch, locator) {
  if (touch) await locator.tap();
  else await locator.click();
}

// A tap or click on a region row's label, which toggles its checkbox.
function rowLabel(page, sel, code) {
  return page.locator(sel + ' .region-dropdown-item').filter({ has: page.locator('input[data-region="' + code + '"]') });
}

// Wait until the channel list shows exactly the server's channels for the
// current selection (asked for in the page, with the same region param).
async function waitListMatchesServer(page) {
  const want = await page.evaluate(async () => {
    const rp = RegionFilter.getRegionParam();
    const r = await fetch('/api/channels' + (rp ? '?region=' + encodeURIComponent(rp) : ''));
    const d = await r.json();
    return d.channels.map((c) => c.name);
  });
  try {
    await page.waitForFunction((names) => {
      const rows = [...document.querySelectorAll('#chList .ch-row-name, #chList .ch-item-name')]
        .map((e) => e.textContent.trim());
      return names.every((n) => rows.some((r) => r.indexOf(n) >= 0)) &&
        (names.indexOf('#chat') >= 0) === rows.some((r) => r.indexOf('#chat') >= 0);
    }, want, { timeout: 8000 });
  } catch (e) {
    const rows = await page.evaluate(() => [...document.querySelectorAll('#chList .ch-row-name, #chList .ch-item-name')].map((x) => x.textContent.trim()));
    throw new Error('channel list ' + JSON.stringify(rows) + ' does not match the server answer ' + JSON.stringify(want));
  }
  return want;
}

async function expectState(page, sel, want, tag) {
  const st = await readControl(page, sel);
  assert(st, tag + ': no dropdown');
  assert(st.open, tag + ': the menu closed after the click');
  const wantChecked = want === null ? ['__all__'].concat(CODES) : want;
  assert(same(st.checked, wantChecked), tag + ': ticked ' + JSON.stringify(st.checked) + ', want ' + JSON.stringify(wantChecked));
  const wantLabel = want === null ? 'All Regions' : want.length <= 2 ? want.join(', ') : want.length + ' Regions';
  assert(st.label === wantLabel, tag + ': trigger reads "' + st.label + '", want "' + wantLabel + '"');
}

async function channelsCase(browser, opts) {
  const { width, height, touch, scheme } = opts;
  const tag = width + 'x' + height + ' ' + (touch ? 'touch' : 'mouse') + ' ' + scheme;
  const ctx = await browser.newContext(Object.assign(
    { viewport: { width, height }, colorScheme: scheme },
    touch ? { hasTouch: true, isMobile: true } : {}));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stubRegions(page);
  await page.goto(BASE + '/#/channels', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#chRegionFilter .region-dropdown-trigger', { timeout: 15000 });
  await page.waitForSelector('#chList .ch-row, #chList .ch-item', { timeout: 15000 });
  const SEL = '#chRegionFilter';
  const trigger = page.locator(SEL + ' .region-dropdown-trigger');

  await step(tag + ': theme is ' + scheme, async () => {
    const t = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    assert(t === scheme, 'data-theme is ' + t);
  });

  await step(tag + ': open: All and every region ticked, no ?region=, full list', async () => {
    await press(page, touch, trigger);
    await expectState(page, SEL, null, 'open');
    assert(await hashRegion(page) === null, 'hash already has region');
    const names = await waitListMatchesServer(page);
    assert(names.indexOf('#chat') >= 0, 'the full list should hold #chat, got ' + names);
    // The sidebar clips its overflow: the menu is placed inside it, so every
    // label and "Only this" button can be hit where it is drawn.
    const missed = await page.evaluate((s) => {
      const menu = document.querySelector(s + ' .region-dropdown-menu');
      return [...menu.querySelectorAll('.region-dropdown-item, .region-only-btn')].filter((el) => {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const b = el.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return !hit || !el.contains(hit);
      }).map((el) => el.textContent.trim());
    }, SEL);
    assert(missed.length === 0, 'not hit at their centre (clipped or covered): ' + missed.join(', '));
    assert(await page.evaluate(() => document.querySelector('.ch-sidebar').scrollLeft) === 0, 'the sidebar scrolled sideways');
    // The menu keeps the 8 px gutter inside the sidebar's edges too (nit F5).
    const edge = await page.evaluate((s) => {
      const m = document.querySelector(s + ' .region-dropdown-menu').getBoundingClientRect();
      const sb = document.querySelector('.ch-sidebar').getBoundingClientRect();
      return { left: m.left - sb.left, right: sb.right - m.right };
    }, SEL);
    assert(edge.left >= 7.5 && edge.right >= 7.5, 'the menu touches the sidebar edge: ' + JSON.stringify(edge));
  });

  await step(tag + ': untick SFO keeps the other five; list, hash and storage follow', async () => {
    await press(page, touch, rowLabel(page, SEL, 'SFO'));
    const want = CODES.filter((c) => c !== 'SFO');
    await expectState(page, SEL, want, 'untick SFO');
    const hr = await hashRegion(page);
    assert(hr && same(hr.split(','), want), 'hash region=' + hr);
    const names = await waitListMatchesServer(page);
    assert(names.indexOf('#chat') < 0, '#chat is only heard in SFO, got ' + names);
    const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), LS_KEY);
    assert(same(stored, want), 'storage ' + JSON.stringify(stored));
  });

  await step(tag + ': untick OAK too: four left, menu still open', async () => {
    await press(page, touch, rowLabel(page, SEL, 'OAK'));
    const want = ['SJC', 'MRY', 'SMF', 'LAX'];
    await expectState(page, SEL, want, 'untick OAK');
    const hr = await hashRegion(page);
    assert(hr && same(hr.split(','), want), 'hash region=' + hr);
    await waitListMatchesServer(page);
  });

  await step(tag + ': reload with no saved selection restores it from the hash', async () => {
    await page.evaluate((k) => localStorage.removeItem(k), LS_KEY);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SEL + ' .region-dropdown-trigger', { timeout: 15000 });
    await page.waitForSelector('#chList .ch-row, #chList .ch-item', { timeout: 15000 });
    await press(page, touch, trigger);
    const want = ['SJC', 'MRY', 'SMF', 'LAX'];
    await expectState(page, SEL, want, 'after reload');
    const hr = await hashRegion(page);
    assert(hr && same(hr.split(','), want), 'hash region=' + hr);
    const names = await waitListMatchesServer(page);
    assert(names.indexOf('#chat') < 0, 'the restored list should not hold #chat');
  });

  await step(tag + ': tick SFO and OAK back: all regions, ?region= removed', async () => {
    await press(page, touch, rowLabel(page, SEL, 'SFO'));
    await expectState(page, SEL, ['SJC', 'MRY', 'SMF', 'LAX', 'SFO'], 'tick SFO');
    const names = await waitListMatchesServer(page);
    assert(names.indexOf('#chat') >= 0, '#chat is back with SFO');
    await press(page, touch, rowLabel(page, SEL, 'OAK'));
    await expectState(page, SEL, null, 'tick OAK');
    assert(await hashRegion(page) === null, 'all regions should drop ?region=, hash ' + await page.evaluate(() => location.hash));
    const stored = await page.evaluate((k) => localStorage.getItem(k), LS_KEY);
    assert(stored === null, 'storage should be cleared, got ' + stored);
    await waitListMatchesServer(page);
  });

  await step(tag + ': "Only this" selects one region, the menu stays open', async () => {
    const only = page.locator(SEL + ' .region-only-btn[data-region-only="SFO"]');
    await press(page, touch, only);
    await expectState(page, SEL, ['SFO'], 'only SFO');
    assert(await hashRegion(page) === 'SFO', 'hash region=' + await hashRegion(page));
    await waitListMatchesServer(page);
    if (touch) {
      // Both tap targets are 44 px and share one 44 px row (#1033 nit F1).
      const box = await only.boundingBox();
      const lab = await rowLabel(page, SEL, 'SFO').boundingBox();
      assert(box && box.height >= 43.5 && box.height <= 44.5, '"Only this" is ' + (box && box.height) + 'px tall on touch, want 44');
      assert(lab && lab.height >= 43.5 && lab.height <= 44.5, 'the SFO label is ' + (lab && lab.height) + 'px tall on touch, want 44');
    }
  });

  await step(tag + ': no page errors', async () => {
    assert(errors.length === 0, errors.join(' | '));
  });
  await ctx.close();
}

// #1033 nit F2: a selection saved in storage shows as ?region= as soon as
// Channels opens from the nav, before any change in the control.
async function savedSelectionFromNav(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await stubRegions(page);
  await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((k) => localStorage.setItem(k, JSON.stringify(['SJC', 'OAK'])), LS_KEY);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await step('Channels from the nav: a saved selection is put in ?region=', async () => {
    await page.locator('.top-nav a[href="#/channels"]:visible').first().click();
    await page.waitForSelector('#chRegionFilter .region-dropdown-trigger', { timeout: 15000 });
    try {
      await page.waitForFunction(() => /^#\/channels\?(?:.*&)?region=/.test(location.hash), null, { timeout: 8000 });
    } catch (e) {
      throw new Error('no ?region= after opening Channels, hash ' + await page.evaluate(() => location.hash));
    }
    const hr = await hashRegion(page);
    assert(hr && same(hr.split(','), ['SJC', 'OAK']), 'hash region=' + hr);
  });
  await ctx.close();
}

// #1033 nit F1: on a 375x560 phone the dropdown on Nodes (trigger low on the
// page) and Packets (inside the filter bar) shows "All" and all 6 regions
// above the bottom nav, with no scrolling, in 44 px rows.
async function phoneMenuFits(browser) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  await stubRegions(page);
  for (const [route, sel] of [['nodes', '#nodesRegionFilter'], ['packets', '#packetsRegionFilter']]) {
    await step('375x560 ' + route + ': All and 6 regions visible above the bottom nav, no scrolling', async () => {
      await page.goto(BASE + '/#/' + route, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(sel + ' .region-dropdown-trigger', { state: 'attached', timeout: 15000 });
      const trigger = page.locator(sel + ' .region-dropdown-trigger');
      if (!(await trigger.isVisible())) await page.locator('.filter-toggle-btn-mirror:visible').first().tap();
      await trigger.tap();
      const r = await page.evaluate((s) => {
        const menu = document.querySelector(s + ' .region-dropdown-menu');
        const m = menu.getBoundingClientRect();
        const nav = document.querySelector('[data-bottom-nav]');
        const floor = nav && nav.getBoundingClientRect().height > 0 ? nav.getBoundingClientRect().top : innerHeight;
        const rows = [...menu.querySelectorAll('.region-dropdown-menu > .region-dropdown-item, .region-dropdown-row')];
        return {
          open: !menu.hidden, floor, top: m.top, bottom: m.bottom,
          scrolls: menu.scrollHeight > menu.clientHeight + 1,
          rows: rows.map((el) => { const b = el.getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; }),
        };
      }, sel);
      assert(r.open, route + ': the menu did not open');
      assert(r.rows.length === 7, route + ': ' + r.rows.length + ' rows, want All + 6');
      assert(!r.scrolls, route + ': the menu scrolls ' + JSON.stringify(r));
      assert(r.top >= 0 && r.bottom <= r.floor + 0.5, route + ': the menu runs under the bottom nav or off the screen ' + JSON.stringify(r));
      // Every row, "All" included, is a 44 px tap target and no taller.
      assert(r.rows.every(([t, b]) => b - t >= 43 && b - t <= 45 && t >= r.top - 0.5 && b <= r.floor + 0.5), route + ': rows ' + JSON.stringify(r));
    });
  }
  await ctx.close();
}

// #1033 G1: a change must not move the open menu. On Packets the first
// untick shows the filter bar's "Clear" button above the trigger, and on
// Channels the right-aligned trigger changes width with its label; both
// used to carry the menu with them, so a quick second tap landed on the
// wrong row ("Only this" on MRY selected OAK). Two quick real taps, or
// clicks, at the spots measured when the menu opened.
async function menuHoldsStill(browser) {
  const cases = [];
  for (const [w, h] of [[375, 560], [360, 640]]) {
    cases.push(['packets', '#packetsRegionFilter', w, h, true]);
    cases.push(['channels', '#chRegionFilter', w, h, true]);
  }
  cases.push(['channels', '#chRegionFilter', 1280, 800, false]);
  for (const [route, sel, w, h, touch] of cases) {
    const tag = w + 'x' + h + ' ' + route;
    const ctx = await browser.newContext(Object.assign({ viewport: { width: w, height: h } }, touch ? { hasTouch: true, isMobile: true } : {}));
    const page = await ctx.newPage();
    await stubRegions(page);
    await step(tag + ': untick SFO then "Only this" on MRY, tapped quickly at the measured spots, selects MRY; the menu does not move', async () => {
      await page.goto(BASE + '/#/' + route, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(sel + ' .region-dropdown-trigger', { state: 'attached', timeout: 15000 });
      const trigger = page.locator(sel + ' .region-dropdown-trigger');
      if (!(await trigger.isVisible())) await page.locator('.filter-toggle-btn-mirror:visible').first().tap();
      await press(page, touch, trigger);
      const spots = () => page.evaluate((s) => {
        const menu = document.querySelector(s + ' .region-dropdown-menu');
        const mid = (el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; };
        const m = menu.getBoundingClientRect();
        const nav = document.querySelector('[data-bottom-nav]');
        return {
          open: !menu.hidden, vw: document.documentElement.clientWidth,
          floor: nav && nav.getBoundingClientRect().height > 0 ? nav.getBoundingClientRect().top : innerHeight,
          menu: [m.left, m.top, m.right, m.bottom].map(Math.round),
          sfo: mid(menu.querySelector('input[data-region="SFO"]').closest('label')),
          mry: mid(menu.querySelector('[data-region-only="MRY"]')),
        };
      }, sel);
      const before = await spots();
      assert(before.open, 'the menu did not open');
      const hit = (p) => (touch ? page.touchscreen.tap(p.x, p.y) : page.mouse.click(p.x, p.y));
      await hit(before.sfo);
      await hit(before.mry);
      await page.waitForTimeout(300); // a page that re-lays out a frame or two later
      const after = await spots();
      const got = await page.evaluate(() => RegionFilter.getSelected());
      assert(after.open, 'the menu closed');
      assert(same(got || [], ['MRY']), 'selected ' + JSON.stringify(got) + ', want ["MRY"]');
      assert(JSON.stringify(after.menu) === JSON.stringify(before.menu), 'the menu moved ' + JSON.stringify(before.menu) + ' -> ' + JSON.stringify(after.menu));
      const [l, , r, b] = after.menu;
      assert(l >= 0 && r <= after.vw && b <= after.floor + 0.5, 'the menu is off the screen or under the bottom nav ' + JSON.stringify(after));
    });
    await ctx.close();
  }
}

async function otherPages(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await stubRegions(page);

  await step('Packets: unticking a region keeps the others, stays open, in ?region=', async () => {
    await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#packetsRegionFilter .region-dropdown-trigger', { timeout: 15000 });
    await page.click('#packetsRegionFilter .region-dropdown-trigger');
    await page.locator('#packetsRegionFilter input[data-region="OAK"]').click();
    const want = CODES.filter((c) => c !== 'OAK');
    await expectState(page, '#packetsRegionFilter', want, 'packets');
    await page.waitForFunction(() => /[?&]region=/.test(location.hash), null, { timeout: 5000 });
    const hr = await hashRegion(page);
    assert(hr && same(hr.split(','), want), 'packets hash region=' + hr);
  });

  await step('Nodes: unticking a region keeps the others and stays open', async () => {
    await page.evaluate((k) => localStorage.removeItem(k), LS_KEY);
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesRegionFilter .region-dropdown-trigger', { timeout: 15000 });
    await page.click('#nodesRegionFilter .region-dropdown-trigger');
    await page.locator('#nodesRegionFilter input[data-region="MRY"]').click();
    const want = CODES.filter((c) => c !== 'MRY');
    await expectState(page, '#nodesRegionFilter', want, 'nodes');
    const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), LS_KEY);
    assert(same(stored, want), 'nodes storage ' + JSON.stringify(stored));
  });
  await ctx.close();
}

async function run() {
  const launchOpts = { args: ['--no-sandbox'] };
  if (process.env.CHROMIUM_PATH) launchOpts.executablePath = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch(launchOpts);
  try {
    for (const scheme of ['light', 'dark']) {
      await channelsCase(browser, { width: 1280, height: 800, touch: false, scheme });
      await channelsCase(browser, { width: 375, height: 560, touch: true, scheme });
    }
    await otherPages(browser);
    await savedSelectionFromNav(browser);
    await phoneMenuFits(browser);
    await menuHoldsStill(browser);
  } finally {
    await browser.close();
  }
  console.log('\n#1033 channels region toggle E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
