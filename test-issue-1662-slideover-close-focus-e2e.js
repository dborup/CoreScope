/**
 * E2E (#1662): closing the slide-over gives the focus back to the row it was
 * opened from, also after the table under it has been drawn again.
 *
 * Below 1024 px a row opens its detail in the slide-over (Observers at any
 * width up to 1023, Nodes and Packets from 641 to 1023). While it is open the
 * table under it can be drawn again: the Observers timer, a theme refresh on
 * Nodes and Packets, a sort. That replaced the row the slide-over came from;
 * closing with Esc or ✕ left the focus on <body>, so the next Tab started
 * from the top of the page. Now closing gives the focus to the same
 * observer's, node's or packet's row, wherever it is now; when it is gone,
 * to the row now in its place. A tap on ✕ does not scroll the list.
 *
 * Checked at 375x560 (touch) and 768x1024; at 1280x800 a row still opens
 * the full page and no slide-over (the change does not reach wide screens).
 * The Observers refresh is the page's own timer, shortened to 1.5 s in this
 * test only, with the client's /api/observers cache shortened with it.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1662-slideover-close-focus-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function newPage(browser, w, h, touch = w < 641) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  await ctx.addInitScript(() => {
    const real = window.setInterval;
    window.setInterval = function (fn, ms, ...rest) {
      return real.call(this, fn, fn && fn.name === 'loadObservers' ? 1500 : ms, ...rest);
    };
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  return { ctx, page, errors, touch };
}

const settle = (page) => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30)))));

// A row's key: its attributes keyAttr (space-separated) joined with '|'.
// Packets' rows are keyed by data-hash and data-id: a group's child rows and
// a packet's flat rows share its hash.
// What has the focus and where every scrolled box (the page included) is.
function focusState(page, rowSel, keyAttr) {
  return page.evaluate(([rowSel, keyAttr]) => {
    const el = document.activeElement;
    const tr = el && el.closest ? el.closest(rowSel) : null;
    const scroll = [window.scrollY];
    document.querySelectorAll('*').forEach((n) => { if (n.scrollTop) scroll.push(n.id || n.className, n.scrollTop); });
    return {
      tag: el ? el.tagName : null,
      key: tr ? keyAttr.split(' ').map(a => tr.getAttribute(a) || '').join('|') : null,
      row: !!tr && el === tr,
      open: !!(window.SlideOver && window.SlideOver.isOpen()),
      scroll: JSON.stringify(scroll),
    };
  }, [rowSel, keyAttr]);
}
const short = (key) => String(key).split('|').map((k, i) => (i ? k : k.slice(0, 10))).join('|');
const describe = (f) => `${f.tag}${f.key ? ' in row ' + short(f.key) : ''}`;

async function openSheet(page, touch, rowSel, k) {
  // Mid-screen, as a reader scrolled there would have it, so that a scroll
  // on closing shows.
  await page.evaluate(([rowSel, k]) => {
    document.querySelectorAll(rowSel)[k].scrollIntoView({ block: 'center' });
  }, [rowSel, k]);
  await page.waitForTimeout(80);
  // Where the reader is, before the sheet opens.
  const scroll = await page.evaluate(() => {
    const out = [window.scrollY];
    document.querySelectorAll('*').forEach((n) => { if (n.scrollTop) out.push(n.id || n.className, n.scrollTop); });
    return JSON.stringify(out);
  });
  const row = page.locator(rowSel).nth(k);
  if (touch) await row.locator('td:visible').nth(1).tap();
  else { await row.focus(); await page.keyboard.press('Enter'); }
  await page.waitForFunction(() => window.SlideOver && window.SlideOver.isOpen() &&
    document.activeElement && !!document.activeElement.closest('.slide-over-panel'));
  await settle(page);
  return scroll;
}

async function closeSheet(page, touch, how) {
  if (how === 'esc') await page.keyboard.press('Escape');
  else if (touch) await page.locator('.slide-over-close').tap();
  else await page.keyboard.press('Enter'); // the ✕ has the focus when the sheet opens
  await page.waitForFunction(() => !window.SlideOver.isOpen());
  await settle(page);
  await page.waitForTimeout(250); // past SlideOver's own deferred focus passes
}

// ── Observers ──────────────────────────────────────────────────────────────
const OBS_ROW = '#obsTable tbody tr[data-observer-id]';
async function openObservers(browser, w, h) {
  const p = await newPage(browser, w, h);
  p.drop = new Set();
  await p.page.route(/\/api\/observers(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.observers = (body.observers || []).filter(o => !p.drop.has(o.id));
    await route.fulfill({ response: res, json: body });
  });
  await p.page.goto(BASE + '/#/observers', { waitUntil: 'domcontentloaded' });
  await p.page.waitForSelector(OBS_ROW);
  await p.page.evaluate(() => { CLIENT_TTL.observers = 500; _apiCache.delete('/observers'); }); // eslint-disable-line no-undef
  await obsRefreshed(p.page);
  return p;
}
async function obsRefreshed(page) {
  await page.evaluate(() => { window.__t1662 = document.getElementById('obsTable'); });
  await page.waitForFunction(() => {
    const t = document.getElementById('obsTable');
    return t && t !== window.__t1662;
  }, null, { timeout: 6000 });
  await settle(page);
}
const obsState = (page) => focusState(page, '#obsTable tbody tr', 'data-observer-id');
const obsKeys = (page) => page.evaluate((s) => Array.from(document.querySelectorAll(s), tr => tr.getAttribute('data-observer-id')), OBS_ROW);

// ── Nodes and Packets (redrawn by a theme refresh) ──────────────────────────
const NODE_ROW = '#nodesBody tr[data-key]';
const PKT_ROW = '#pktBody tr[data-hash]';
async function openList(browser, w, h, hash, rowSel, touch, prepare) {
  const p = await newPage(browser, w, h, touch);
  if (prepare) await prepare(p.page);
  await p.page.goto(BASE + hash, { waitUntil: 'domcontentloaded' });
  await p.page.waitForFunction((s) => document.querySelectorAll(s).length >= 8, rowSel);
  await p.page.waitForTimeout(600); // past the cold-load theme-refresh (#1390)
  return p;
}
// A theme refresh, as the customizer or an admin change sends it, draws
// every row again.
async function themeRefreshed(page, rowSel) {
  await page.evaluate((s) => {
    window.__r1662 = document.querySelector(s);
    window.dispatchEvent(new CustomEvent('theme-refresh', { detail: { changedAt: Date.now() } }));
  }, rowSel);
  await page.waitForFunction(() => window.__r1662 && !window.__r1662.isConnected);
  await settle(page);
}
// A click on a sortable header, under the open sheet (its backdrop takes a
// real click).
async function sortedBy(page, th, rowSel) {
  await page.evaluate(([th, s]) => {
    window.__r1662 = document.querySelector(s);
    document.querySelector(th).click();
  }, [th, rowSel]);
  await page.waitForFunction(() => window.__r1662 && !window.__r1662.isConnected);
  await settle(page);
}
const keysOf = (page, rowSel, attr) => page.evaluate(([s, a]) => Array.from(document.querySelectorAll(s),
  tr => a.split(' ').map(n => tr.getAttribute(n) || '').join('|')), [rowSel, attr]);

function expectBack(after, before, what, { scroll = true } = {}) {
  assert(!after.open, `${what}: the slide-over is still open`);
  assert(after.row && after.key === before.key, `${what}: the focus is on ${describe(after)}, not row ${short(before.key)}`);
  if (scroll) assert(after.scroll === before.scroll, `${what}: the list scrolled ${before.scroll} -> ${after.scroll}`);
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1662 Closing the slide-over gives the focus back to the row: ${BASE} ===`);

  for (const [w, h] of [[375, 560], [768, 1024]]) {
    const at = `${w}x${h}`;

    await step(`${at} Observers: two refreshes, then Esc, gives the same observer's row`, async () => {
      const { ctx, page, errors, touch } = await openObservers(browser, w, h);
      try {
        const scroll = await openSheet(page, touch, OBS_ROW, 4);
        const key = (await obsKeys(page))[4];
        const before = { ...(await obsState(page)), scroll, key };
        await obsRefreshed(page);
        await obsRefreshed(page);
        await closeSheet(page, touch, 'esc');
        expectBack(await obsState(page), before, 'Esc');
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${at} Observers: ✕ (${w < 641 ? 'a tap' : 'Enter'}) after a refresh gives the row, without scrolling`, async () => {
      const { ctx, page, touch } = await openObservers(browser, w, h);
      try {
        const scroll = await openSheet(page, touch, OBS_ROW, 6);
        const before = { ...(await obsState(page)), scroll, key: (await obsKeys(page))[6] };
        if (touch) assert(before.scroll !== '[0]', 'precondition: the list is scrolled');
        await obsRefreshed(page);
        await closeSheet(page, touch, 'x');
        expectBack(await obsState(page), before, '✕');
      } finally { await ctx.close(); }
    });

    await step(`${at} Observers: a changed sort moves the row; closing finds it`, async () => {
      const { ctx, page, touch } = await openObservers(browser, w, h);
      try {
        const scroll = await openSheet(page, touch, OBS_ROW, 2);
        const keys = await obsKeys(page);
        const before = { ...(await obsState(page)), scroll, key: keys[2] };
        await page.evaluate(() => {
          window.__t1662 = document.getElementById('obsTable');
          document.querySelector('#obsTable th[data-sort-key="name"]').click();
        });
        await page.waitForFunction(() => document.getElementById('obsTable') !== window.__t1662 ||
          !window.__t1662.querySelector('tbody tr'));
        await obsRefreshed(page);
        const now = await obsKeys(page);
        assert(now.indexOf(before.key) !== 2, 'precondition: the sort moved the row');
        await closeSheet(page, touch, 'esc');
        const after = await obsState(page);
        assert(after.row && after.key === before.key, `the focus is on ${describe(after)}, not row ${short(before.key)}`);
      } finally { await ctx.close(); }
    });

    await step(`${at} Observers: a gone observer gives the row now in its place`, async () => {
      const p = await openObservers(browser, w, h);
      const { ctx, page, touch } = p;
      try {
        const scroll = await openSheet(page, touch, OBS_ROW, 3);
        const keys = await obsKeys(page);
        const before = { ...(await obsState(page)), scroll, key: keys[3] };
        p.drop.add(keys[3]);
        await obsRefreshed(page);
        await page.waitForFunction((id) => !document.querySelector('#obsTable tbody tr[data-observer-id="' + CSS.escape(id) + '"]'), keys[3]);
        await closeSheet(page, touch, 'esc');
        const after = await obsState(page);
        assert(after.row && after.key === keys[4], `the focus is on ${describe(after)}, not the next row ${keys[4].slice(0, 10)}`);
        assert(after.scroll === before.scroll, `the list scrolled ${before.scroll} -> ${after.scroll}`);
      } finally { await ctx.close(); }
    });
  }

  // Nodes and Packets open the slide-over from 641 to 1023 px only.
  for (const pg of [
    { name: 'Nodes', hash: '/#/nodes', row: NODE_ROW, attr: 'data-key', state: (page) => focusState(page, '#nodesBody tr', 'data-key'), sortTh: '#nodesTable th[data-sort-key="name"]', tapRow: 9 },
    { name: 'Packets', hash: '/#/packets?timeWindow=180', row: PKT_ROW, attr: 'data-hash data-id', state: (page) => focusState(page, '#pktBody tr', 'data-hash data-id'), sortTh: '#pktTable th[data-sort-key="hash"]', tapRow: 24 },
  ]) {
    const at = '768x1024 ' + pg.name;

    await step(`${at}: two refreshes, then Esc, gives the same row`, async () => {
      const { ctx, page, errors } = await openList(browser, 768, 1024, pg.hash, pg.row);
      try {
        const scroll = await openSheet(page, false, pg.row, 5);
        const before = { ...(await pg.state(page)), scroll, key: (await keysOf(page, pg.row, pg.attr))[5] };
        await themeRefreshed(page, pg.row);
        await themeRefreshed(page, pg.row);
        await closeSheet(page, false, 'esc');
        expectBack(await pg.state(page), before, 'Esc');
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${at} (touch): a tap on ✕ after a refresh gives the row, without scrolling`, async () => {
      const { ctx, page } = await openList(browser, 768, 1024, pg.hash, pg.row, true);
      try {
        const scroll = await openSheet(page, true, pg.row, pg.tapRow);
        const before = { ...(await pg.state(page)), scroll, key: (await keysOf(page, pg.row, pg.attr))[pg.tapRow] };
        assert(before.scroll !== '[0]', 'precondition: the list is scrolled');
        await themeRefreshed(page, pg.row);
        await closeSheet(page, true, 'x');
        // Not the scroll on Packets: from 641 to 1023 px every redraw of its
        // virtual list moves the list up by about a row, with or without the
        // slide-over (a separate bug, not the focus); closing redraws it.
        expectBack(await pg.state(page), before, 'tap on ✕', { scroll: pg.name !== 'Packets' });
      } finally { await ctx.close(); }
    });

    await step(`${at}: a changed sort moves the row; ✕ finds it`, async () => {
      const { ctx, page } = await openList(browser, 768, 1024, pg.hash, pg.row);
      try {
        const scroll = await openSheet(page, false, pg.row, 2);
        const before = { ...(await pg.state(page)), scroll, key: (await keysOf(page, pg.row, pg.attr))[2] };
        await sortedBy(page, pg.sortTh, pg.row);
        const now = await keysOf(page, pg.row, pg.attr);
        assert(now.indexOf(before.key) !== 2, 'precondition: the sort moved the row');
        await closeSheet(page, false, 'x');
        const after = await pg.state(page);
        // A row the sort took out of the drawn part of a long list is not
        // scrolled to: the row now in its place has the focus.
        if (now.includes(before.key)) assert(after.row && after.key === before.key, `the focus is on ${describe(after)}, not row ${short(before.key)}`);
        else assert(after.row && after.key === now[Math.min(2, now.length - 1)], `the focus is on ${describe(after)}, not the row in its place`);
      } finally { await ctx.close(); }
    });

    await step(`${at}: a gone row gives the row now in its place`, async () => {
      const { ctx, page } = await openList(browser, 768, 1024, pg.hash, pg.row);
      try {
        const scroll = await openSheet(page, false, pg.row, 3);
        const keys = await keysOf(page, pg.row, pg.attr);
        const place = await page.evaluate(([s, k]) => document.querySelectorAll(s)[k].sectionRowIndex, [pg.row, 3]);
        const before = { ...(await pg.state(page)), scroll, key: keys[3], place };
        // Leave that one row out of the list: a search on Nodes, a filter on
        // Packets, typed under the open sheet.
        if (pg.name === 'Nodes') {
          // The search matches name or pubkey prefix: every other node of
          // the first rows, by the first characters of its key.
          if (keys[0][0] === keys[3][0]) throw new Error('precondition: row 3 shares the first character with row 0');
          await page.evaluate((k) => {
            window.__r1662 = document.querySelector('#nodesBody tr[data-key="' + k + '"]');
            const s = document.getElementById('nodeSearch');
            s.value = document.querySelectorAll('#nodesBody tr[data-key]')[0].getAttribute('data-key').slice(0, 1);
            s.dispatchEvent(new Event('input', { bubbles: true }));
          }, keys[3]);
        } else {
          await page.evaluate((k) => {
            window.__r1662 = document.querySelector('#pktBody tr[data-hash="' + k + '"]');
            const s = document.getElementById('packetFilterInput');
            s.value = 'hash != "' + k + '"';
            s.dispatchEvent(new Event('input', { bubbles: true }));
          }, keys[3].split('|')[0]);
        }
        await page.waitForFunction((s) => !window.__r1662.isConnected && document.querySelectorAll(s).length > 0, pg.row);
        await settle(page);
        const now = await keysOf(page, pg.row, pg.attr);
        assert(!now.includes(keys[3]), 'precondition: the row is gone');
        if (pg.name === 'Packets') assert(!now.some(k => k.startsWith(keys[3].split('|')[0] + '|')), 'precondition: the packet is gone');
        await closeSheet(page, false, 'esc');
        const after = await pg.state(page);
        // The row now in its place: the rows are counted in the table body,
        // Packets' virtual-scroll spacer included, as TableFocus counts them.
        const stand = await page.evaluate(([s, place]) => {
          const rows = document.querySelector(s).parentNode.rows;
          return rows[Math.min(place, rows.length - 1)] === document.activeElement;
        }, [pg.row, before.place]);
        assert(after.row && stand, `the focus is on ${describe(after)}, not the row now in place ${before.place}`);
        assert(after.scroll === before.scroll, `the list scrolled ${before.scroll} -> ${after.scroll}`);
      } finally { await ctx.close(); }
    });
  }

  // A group's child row shares its packet's hash with the group's header:
  // closing gives the child row it was opened from, not the header.
  // The fixture's live packets have one observation each: the newest packet
  // is answered in the browser with a second one (another id, observer).
  await step('768x1024 Packets: a group\'s child row, two refreshes, then Esc, gives that child row', async () => {
    let hash = null;
    const prepare = async (pg) => {
      await pg.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        const top = body.packets && body.packets[0];
        if (top) { hash = top.hash; top.count = 2; top.observation_count = 2; top.observer_count = 2; }
        await route.fulfill({ response: res, json: body });
      });
      await pg.route(/\/api\/packets\/[0-9a-f]+(\?.*)?$/, async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        const obs = body.observations || [];
        if (hash && route.request().url().includes('/packets/' + hash) && obs.length === 1) {
          obs.push({ ...obs[0], id: Number(obs[0].id) + 900000000, observer_id: 'E2E1662OBSERVER', observer_name: 'E2E 1662' });
        }
        await route.fulfill({ response: res, json: body });
      });
    };
    const { ctx, page } = await openList(browser, 768, 1024, '/#/packets?timeWindow=180', PKT_ROW, false, prepare);
    const state = (pg) => focusState(pg, '#pktBody tr', 'data-hash data-id');
    try {
      assert(hash && await page.$('#pktBody tr.group-header[data-hash="' + hash + '"]'), 'precondition: a group with more than one observation');
      // The caret expands the group and opens its detail; Esc closes that.
      await page.click('#pktBody tr[data-hash="' + hash + '"] td.col-expand');
      await page.waitForFunction(() => document.querySelectorAll('#pktBody tr.group-child').length > 1);
      if (await page.evaluate(() => window.SlideOver.isOpen())) await closeSheet(page, false, 'esc');
      const child = '#pktBody tr.group-child';
      const scroll = await openSheet(page, false, child, 1);
      const key = (await keysOf(page, child, 'data-hash data-id'))[1];
      assert(key.split('|')[0] === hash && key.split('|')[1], 'precondition: a child row of the group');
      const before = { ...(await state(page)), scroll, key };
      await themeRefreshed(page, PKT_ROW);
      await themeRefreshed(page, PKT_ROW);
      await closeSheet(page, false, 'esc');
      expectBack(await state(page), before, 'Esc');
    } finally { await ctx.close(); }
  });

  await step('1280x800: a row still opens the full page, not the slide-over', async () => {
    const { ctx, page } = await openObservers(browser, 1280, 800);
    try {
      const id = (await obsKeys(page))[2];
      await page.locator(OBS_ROW).nth(2).focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction((id) => decodeURIComponent(location.hash) === '#/observers/' + id, id);
      assert(!(await page.evaluate(() => window.SlideOver && window.SlideOver.isOpen())), 'a slide-over opened at 1280 px');
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
