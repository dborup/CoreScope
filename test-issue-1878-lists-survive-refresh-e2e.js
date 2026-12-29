#!/usr/bin/env node
/**
 * E2E (#1878): an open list on Analytics survives the tab's 60 s refresh
 * and theme-refresh.
 *
 * Foreign Traffic, Wardriving and Areas fold each list to its top 10 behind
 * "Show all N" and draw the whole tab again every 60 s and on theme-refresh;
 * the Prefix Tool draws itself again on theme-refresh. Each redraw folded
 * what the reader had opened. The 60 s refresh here is the page's own
 * interval, run on Playwright's clock (clock.fastForward); theme-refresh is
 * the event app.js sends. The fixture has too few rows for "Show all" on
 * these tabs, so /api/nodes (its answer from the server, with unscoped relay
 * counts on its first repeaters), /api/analytics/wardriving (+ its
 * sender-messages) and /api/analytics/areas are answered in the browser in
 * the server's shape, with one row more after the first answer, so the
 * refresh brings new data. The Prefix Tool uses the fixture as it is.
 *
 * Asserts, at 1280x800 and at 375x560 with touch (real taps), each from a
 * cold start:
 *   1. Foreign Traffic: "Show all" opened with a tap or a click stays open
 *      across the 60 s refresh, with the new row and count, the focus on
 *      its button and the scroll; across theme-refresh too, and the tab is
 *      never replaced by the "Loading" placeholder; leaving the tab and
 *      coming back starts folded;
 *   2. Wardriving: a sender row past the first 10 (drawn by "Show all")
 *      opens its drill-down; the open list and the drill-down survive the
 *      60 s refresh and theme-refresh with no new sender-messages request,
 *      with the focus and the scroll; an ongoing session's drill-down and
 *      focus survive the 60 s refresh that moves its end, and of a
 *      sender's two sessions the one that was open stays open; another
 *      window starts folded;
 *   3. Areas: the sort chosen by a header and the open list survive the
 *      60 s refresh and theme-refresh, with the new row, the focus on the
 *      header and the scroll, no placeholder; another time window starts
 *      over (folded, default sort);
 *   4. Prefix Tool: the open Network Overview and an open "colliding
 *      slices" panel survive theme-refresh, with the focus on its button
 *      and the scroll; a prefix typed, a length chosen under Generate and
 *      a prefix generated (#1863) while the redraw waits for its (held)
 *      answer are what it draws; leaving the tool and coming back starts
 *      folded;
 *   5. no page error.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1878-lists-survive-refresh-e2e.js
 * (a server on the fixture prepared by scripts/prepare-e2e-fixture.sh).
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const range = (n) => Array.from({ length: n }, (_, i) => i);
const iso = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString();

// A session's times as the server writes them (RFC 3339, whole seconds),
// minutes before the suite started: they stay the same from one answer to
// the next, as a session's start does on the server (db.go).
const T0 = Date.now();
const at = (mins) => new Date(T0 - mins * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
// Driver 00's two sessions, most recent first: the ongoing one, whose end
// moves on by a minute with each answer (answer: its count), and an
// earlier one.
const D00_NOW = at(30), D00_EARLIER = at(55);
function sessions(n, answer) {
  const row = (sender, startTime, endTime) => ({ sender, startTime, endTime,
    durationMinutes: 10, messageCount: 3, entryPointCount: 1, observerCount: 1, airtimeMs: 100 });
  return [row('Driver 00', D00_NOW, at(20 - answer)), row('Driver 00', D00_EARLIER, at(50))]
    .concat(range(n).slice(1).map((i) => row('Driver ' + String(i).padStart(2, '0'), at(60 + i), at(58 + i))));
}

// /api/analytics/wardriving in the server's shape (route_wardriving.go),
// n senders and n + 1 sessions.
function wardriving(n, win, answer) {
  return {
    window: win, channel: '#wardriving', totalMessages: 10 * n,
    timeSeries: [{ t: iso(60), count: 5 }, { t: iso(0), count: 5 }],
    topSenders: range(n).map((i) => ({ sender: 'Driver ' + String(i).padStart(2, '0'), count: 100 - i })),
    entryPoints: [], observers: [], signalTimeSeries: [],
    sessions: sessions(n, answer || 0),
    gpsShares: [],
    discovery: { requests: 0, answers: 0, timeSeries: [], observers: [], observerCount: 0, repeaters: [], repeaterCount: 0,
      unnamedAnswers: 0, fixedStationsChecked: true, fixedStations: [], fixedStationRequests: 0, fixedStationMinHours: 3 },
  };
}
// /api/analytics/areas in the server's shape (areas_analytics.go), n areas.
function areas(n) {
  return {
    density: range(n).map((i) => ({ areaKey: 'A' + i, label: 'Area ' + String(i).padStart(2, '0'), total: 20 + i, active: 15, degraded: 2, silent: (i * 7) % 5, roleCounts: { repeater: 3 } })),
    bridgeNodes: [], positionGaps: [], unpositionedTotal: 0, unpositionedNoNeighborFix: 0, estimatedNodes: [],
  };
}

async function newPage(browser, ctxOpts) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // n: the rows of the next answer of each faked list.
  // hold: a promise /api/nodes waits for (a slow answer), or null.
  const state = { relays: 12, drivers: 12, areas: 12, senderRequests: 0, wardrivingAnswers: 0, hold: null };
  await page.route(/\/api\/nodes\?/, async (route) => {
    if (state.hold) await state.hold;
    const res = await route.fetch();
    const data = await res.json();
    let k = 0;
    (data.nodes || []).forEach((n) => {
      const on = n.role === 'repeater' && k < state.relays;
      if (n.role === 'repeater') k++;
      n.unscoped_relay_count_24h = on ? 100 - k : 0;
      n.relay_count_24h = on ? 200 : 0;
    });
    return route.fulfill({ response: res, json: data });
  });
  await page.route(/\/api\/analytics\/wardriving/, (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/sender-messages')) {
      state.senderRequests++;
      return route.fulfill({ json: { messages: [{ transmissionId: 1, timestamp: iso(25), pathPrefixes: [], observations: [], lat: null, lon: null }] } });
    }
    return route.fulfill({ json: wardriving(state.drivers, u.searchParams.get('window') || '24h', state.wardrivingAnswers++) });
  });
  await page.route(/\/api\/analytics\/areas(\?|$)/, (route) => route.fulfill({ json: areas(state.areas) }));
  // The page's own timers run on this clock; time flows as usual.
  await page.clock.install();
  // Whether a tab was ever replaced by its "Loading" placeholder.
  await page.addInitScript(() => {
    window.__placeholders = 0;
    new MutationObserver(() => {
      const el = document.getElementById('analyticsContent');
      if (el && /^\s*Loading (repeater relay stats|area analytics|prefix data)/.test(el.textContent)) window.__placeholders++;
    }).observe(document, { childList: true, subtree: true });
  });
  return { ctx, page, errors, state };
}

const press = async (page, phone, loc) => { if (phone) await loc.tap(); else await loc.click(); };
const scrollTop = (page) => page.evaluate(() => document.scrollingElement.scrollTop);

// Puts sel in the middle of the window, as a reader scrolled there.
async function scrollTo(page, sel) {
  await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
  return scrollTop(page);
}

// The rows of a list's own table (not those of a drill-down inside it).
const LIST_ROWS = 'table:not(.analytics-table *) > tbody > tr:not([data-wd-expansion])';

// The list container, its rows, its toggle and the focus.
const readList = (page, id) => page.evaluate(([i, ROWS]) => {
  const c = document.getElementById(i);
  // Found by its tab's attribute, as before the fix, so a step fails on
  // the old page for the reason it is about.
  const btn = c && c.querySelector('[data-ft-toggle], [data-wd-toggle], [data-areas-density-toggle]');
  const a = document.activeElement;
  return {
    rows: c ? c.querySelectorAll(ROWS).length : 0,
    text: btn ? btn.textContent.trim() : null,
    focus: a && c && c.contains(a) ? (a === btn ? 'toggle' : (a.dataset.sortCol || a.dataset.wdSender || a.tagName)) : null,
  };
}, [id, LIST_ROWS]);

// Marks the container, then waits until a redraw replaced it and (with
// rows) the new one has that many body rows.
async function markList(page, id) {
  await page.evaluate((i) => document.getElementById(i).setAttribute('data-before-redraw', ''), id);
}
async function waitRedrawn(page, id, rows) {
  await page.waitForFunction(([i, n, ROWS]) => {
    const c = document.getElementById(i);
    return c && !c.hasAttribute('data-before-redraw') && (!n || c.querySelectorAll(ROWS).length === n);
  }, [id, rows || 0, LIST_ROWS]);
}

// The tab's 60 s refresh, on the page's clock. Foreign Traffic's nodes are
// cached for 90 s (CLIENT_TTL.nodeList): it is run 95 s on, as the
// refresh after the cache ran out; the interval fires once.
const refresh60 = (page, ms) => page.clock.fastForward(ms || 61000);
async function themeRefresh(page) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
}

async function foreignTrafficChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors, state } = await newPage(browser, ctxOpts);
  const ID = 'foreignTrafficRelays', BTN = '#' + ID + ' [data-ft-toggle]';
  try {
    await step(label + ': #1878 Foreign Traffic: an open list survives the 60 s refresh, with the new row, the focus and the scroll', async () => {
      await page.goto(BASE + '/#/analytics?tab=foreign-traffic', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(BTN);
      await press(page, phone, page.locator(BTN));
      await page.waitForFunction((i) => document.querySelectorAll('#' + i + ' tbody tr').length === 12, ID);
      await page.focus(BTN);
      const before = await readList(page, ID);
      assert.deepEqual(before, { rows: 12, text: 'Show fewer', focus: 'toggle' });
      const top = await scrollTo(page, BTN);
      assert(top > 0, 'set-up: the page scrolled');
      state.relays = 13;
      await markList(page, ID);
      await refresh60(page, 95000);
      await waitRedrawn(page, ID, 13);
      assert.deepEqual(await readList(page, ID), { rows: 13, text: 'Show fewer', focus: 'toggle' });
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
      assert.equal(await page.getAttribute(BTN, 'aria-expanded'), 'true', 'the button says the list is open');
    });

    await step(label + ': #1878 Foreign Traffic: theme-refresh keeps it, with no placeholder; leaving the tab and coming back starts folded', async () => {
      const top = await scrollTop(page);
      await page.evaluate(() => { window.__placeholders = 0; });
      await markList(page, ID);
      await themeRefresh(page);
      await waitRedrawn(page, ID);
      assert.deepEqual(await readList(page, ID), { rows: 13, text: 'Show fewer', focus: 'toggle' });
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
      assert.equal(await page.evaluate(() => window.__placeholders), 0, 'the tab was replaced by "Loading…"');
      await press(page, phone, page.locator('.tab-btn[data-tab="wardriving"]'));
      await page.waitForSelector('#wardrivingSenders');
      await press(page, phone, page.locator('.tab-btn[data-tab="foreign-traffic"]'));
      await page.waitForSelector(BTN);
      assert.deepEqual(await readList(page, ID), { rows: 10, text: 'Show all 13 repeaters', focus: null });
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function wardrivingChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors, state } = await newPage(browser, ctxOpts);
  const ID = 'wardrivingSenders', BTN = '#' + ID + ' [data-wd-toggle]';
  const LATE = '#' + ID + ' [data-wd-sender="Driver 11"]';
  const drill = () => page.evaluate((s) => {
    const b = document.querySelector(s);
    const next = b && b.closest('tr').nextElementSibling;
    return { expanded: b ? b.getAttribute('aria-expanded') : null, open: !!(next && next.hasAttribute('data-wd-expansion')), text: next ? next.textContent.slice(0, 40) : '' };
  }, LATE);
  try {
    await step(label + ': #1878 Wardriving: a sender drawn by "Show all" opens its drill-down', async () => {
      await page.goto(BASE + '/#/analytics?tab=wardriving', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(BTN);
      await press(page, phone, page.locator(BTN));
      await page.waitForSelector(LATE);
      await press(page, phone, page.locator(LATE));
      await page.waitForFunction((s) => {
        const b = document.querySelector(s);
        const next = b && b.closest('tr').nextElementSibling;
        return next && next.hasAttribute('data-wd-expansion') && !/Loading/.test(next.textContent);
      }, LATE);
      assert.equal(state.senderRequests, 1, 'one sender-messages request');
    });

    await step(label + ': #1878 Wardriving: the open list and drill-down survive the 60 s refresh and theme-refresh, with no new request', async () => {
      await page.focus(BTN);
      const top = await scrollTo(page, BTN);
      const opened = await drill();
      assert.deepEqual([opened.expanded, opened.open], ['true', true]);
      state.drivers = 13;
      await markList(page, ID);
      await refresh60(page);
      await waitRedrawn(page, ID, 13);
      assert.deepEqual(await readList(page, ID), { rows: 13, text: 'Show fewer', focus: 'toggle' });
      assert.deepEqual(await drill(), opened, 'the drill-down closed');
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
      await markList(page, ID);
      await themeRefresh(page);
      await waitRedrawn(page, ID, 13);
      assert.deepEqual(await readList(page, ID), { rows: 13, text: 'Show fewer', focus: 'toggle' });
      assert.deepEqual(await drill(), opened, 'the drill-down closed at theme-refresh');
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
      assert.equal(state.senderRequests, 1, 'a redraw asked for the drill-down again');
    });

    await step(label + ': #1878 Wardriving: an ongoing session\'s drill-down survives the 60 s refresh that moves its end; two sessions of one sender stay apart', async () => {
      const S = (since) => '#wardrivingSessions [data-wd-sender="Driver 00"][data-wd-since="' + since + '"]';
      const sessionDrill = () => page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('#wardrivingSessions tbody > tr'));
        const i = rows.findIndex((r) => r.hasAttribute('data-wd-expansion'));
        const b = i > 0 ? rows[i - 1].querySelector('[data-wd-sender]') : null;
        const a = document.activeElement;
        return {
          under: b ? b.dataset.wdSince : null,
          expanded: Array.from(document.querySelectorAll('#wardrivingSessions [aria-expanded="true"]')).map((x) => x.dataset.wdSince),
          focus: a && a.dataset && a.dataset.wdSender ? a.dataset.wdSince : null,
        };
      });
      const loaded = (since) => page.waitForFunction((s) => {
        const b = document.querySelector(s);
        const next = b && b.closest('tr').nextElementSibling;
        return next && next.hasAttribute('data-wd-expansion') && !/Loading/.test(next.textContent);
      }, S(since));
      for (const since of [D00_NOW, D00_EARLIER]) {
        await press(page, phone, page.locator(S(since)));
        await loaded(since);
        await page.focus(S(since));
        const until = await page.getAttribute(S(since), 'data-wd-until');
        const requests = state.senderRequests;
        const opened = await sessionDrill();
        assert.deepEqual(opened, { under: since, expanded: [since], focus: since });
        await markList(page, 'wardrivingSessions');
        await refresh60(page);
        await waitRedrawn(page, 'wardrivingSessions');
        if (since === D00_NOW) assert.notEqual(await page.getAttribute(S(since), 'data-wd-until'), until, 'the refresh moved the session\'s end');
        assert.deepEqual(await sessionDrill(), opened, 'the drill-down closed or moved to another session');
        assert.equal(state.senderRequests, requests, 'the refresh asked for the drill-down again');
      }
    });

    await step(label + ': #1878 Wardriving: another window starts folded', async () => {
      await markList(page, ID);
      await press(page, phone, page.locator('[data-wdwin="7d"]'));
      await waitRedrawn(page, ID);
      assert.deepEqual(await readList(page, ID), { rows: 10, text: 'Show all 13 senders', focus: null });
      assert.equal((await drill()).open, false);
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function areasChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors, state } = await newPage(browser, ctxOpts);
  const ID = 'areasDensity', BTN = '#' + ID + ' [data-areas-density-toggle]', TH = '#' + ID + ' th[data-sort-col="area"]';
  const order = () => page.evaluate((i) => Array.from(document.querySelectorAll('#' + i + ' tbody tr td:first-child')).map((td) => td.textContent), ID);
  const sortOf = () => page.evaluate((s) => document.querySelector(s).getAttribute('aria-sort'), TH);
  try {
    await step(label + ': #1878 Areas: the chosen sort and the open list survive the 60 s refresh, with the new row, the focus and the scroll', async () => {
      await page.goto(BASE + '/#/analytics?tab=areas', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(BTN);
      await press(page, phone, page.locator(TH));
      await page.waitForFunction((s) => document.querySelector(s).getAttribute('aria-sort') === 'ascending', TH);
      await press(page, phone, page.locator(BTN));
      await page.waitForFunction((i) => document.querySelectorAll('#' + i + ' tbody tr').length === 12, ID);
      await page.focus(TH);
      const top = await scrollTo(page, BTN);
      state.areas = 13;
      await markList(page, ID);
      await refresh60(page);
      await waitRedrawn(page, ID, 13);
      const after = await readList(page, ID);
      assert.deepEqual(after, { rows: 13, text: 'Show fewer', focus: 'area' });
      assert.equal(await sortOf(), 'ascending');
      assert.deepEqual(await order(), range(13).map((i) => 'Area ' + String(i).padStart(2, '0')));
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
    });

    await step(label + ': #1878 Areas: theme-refresh keeps them with no placeholder; another time window starts over', async () => {
      const top = await scrollTop(page);
      await page.evaluate(() => { window.__placeholders = 0; });
      await markList(page, ID);
      await themeRefresh(page);
      await waitRedrawn(page, ID);
      assert.deepEqual(await readList(page, ID), { rows: 13, text: 'Show fewer', focus: 'area' });
      assert.equal(await sortOf(), 'ascending');
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
      assert.equal(await page.evaluate(() => window.__placeholders), 0, 'the tab was replaced by "Loading…"');
      await page.selectOption('#analyticsTimeWindow', '24h');
      await page.waitForFunction(([i]) => {
        const c = document.getElementById(i);
        return c && c.querySelectorAll('tbody tr').length === 10;
      }, [ID]);
      assert.equal(await sortOf(), 'none', 'the sort survived another window');
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

async function prefixToolChecks(browser, label, ctxOpts) {
  const phone = ctxOpts === PHONE;
  const { ctx, page, errors, state } = await newPage(browser, ctxOpts);
  page.__1878 = { state };
  const read = () => page.evaluate(() => {
    const btn = document.querySelector('[data-pt-collide-toggle]');
    const panel = btn && document.getElementById(btn.dataset.target);
    return {
      overview: document.getElementById('ptOverviewBody').style.display !== 'none',
      panel: panel ? panel.style.display : null,
      expanded: btn ? btn.getAttribute('aria-expanded') : null,
      arrow: btn ? /↓/.test(btn.textContent) : null,
      focused: !!btn && document.activeElement === btn,
    };
  });
  try {
    await step(label + ': #1878 Prefix Tool: the open overview and "colliding slices" panel survive theme-refresh, with the focus and the scroll', async () => {
      await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#ptOverviewToggle');
      await press(page, phone, page.locator('#ptOverviewToggle'));
      const btn = page.locator('[data-pt-collide-toggle]').first();
      await btn.waitFor();
      await press(page, phone, btn);
      await page.waitForFunction(() => document.querySelector('[data-pt-collide-toggle]').getAttribute('aria-expanded') === 'true');
      await page.focus('[data-pt-collide-toggle]');
      const before = await read();
      assert.deepEqual(before, { overview: true, panel: 'block', expanded: 'true', arrow: true, focused: true });
      const top = await scrollTo(page, '[data-pt-collide-toggle]');
      await page.evaluate(() => { window.__placeholders = 0; document.getElementById('ptOverview').setAttribute('data-before-redraw', ''); });
      await themeRefresh(page);
      await page.waitForFunction(() => { const o = document.getElementById('ptOverview'); return o && !o.hasAttribute('data-before-redraw'); });
      assert.deepEqual(await read(), before);
      assert(Math.abs((await scrollTop(page)) - top) <= 1, 'the page scrolled');
      assert.equal(await page.evaluate(() => window.__placeholders), 0, 'the tool was replaced by "Loading…"');
    });

    await step(label + ': #1878 Prefix Tool: what is typed while a redraw waits for its answer is what it draws', async () => {
      // The tool stays on screen during a redraw's fetch; the nodes answer
      // is held (the cached one ran out: 100 s on), and the reader types.
      const { state } = page.__1878;
      let release;
      state.hold = new Promise((r) => { release = r; });
      await page.fill('#ptPrefixInput', 'A1');
      await page.clock.fastForward(100000);
      await page.evaluate(() => document.getElementById('ptOverview').setAttribute('data-before-redraw', ''));
      await themeRefresh(page);
      await page.focus('#ptPrefixInput');
      await page.fill('#ptPrefixInput', 'A1B2');
      state.hold = null;
      release();
      await page.waitForFunction(() => { const o = document.getElementById('ptOverview'); return o && !o.hasAttribute('data-before-redraw'); });
      const after = await page.evaluate(() => ({ value: document.getElementById('ptPrefixInput').value, focused: document.activeElement && document.activeElement.id }));
      assert.deepEqual(after, { value: 'A1B2', focused: 'ptPrefixInput' }, 'the redraw put back what was there before the fetch');
    });

    await step(label + ': #1878 Prefix Tool: a length and a generated prefix chosen while a redraw waits for its answer are what it draws (#1863)', async () => {
      // As above: the answer is held, and meanwhile the reader generates a
      // 1-byte prefix, then chooses 3-byte without generating.
      const { state } = page.__1878;
      const readGen = () => page.evaluate(() => {
        const res = document.getElementById('ptGenResult');
        return {
          chosen: document.querySelector('input[name="ptGenSize"]:checked')?.value,
          size: res.dataset.size || null,
          prefix: res.dataset.prefix || null,
          shown: res.querySelector('code')?.textContent || null,
        };
      });
      let release;
      state.hold = new Promise((r) => { release = r; });
      await page.clock.fastForward(100000);
      await page.evaluate(() => document.getElementById('ptOverview').setAttribute('data-before-redraw', ''));
      await themeRefresh(page);
      await press(page, phone, page.locator('input[name="ptGenSize"][value="1"]'));
      await press(page, phone, page.locator('#ptGenBtn'));
      await page.waitForSelector('#ptGenResult code');
      await press(page, phone, page.locator('input[name="ptGenSize"][value="3"]'));
      const before = await readGen();
      assert.equal(before.chosen, '3');
      assert.equal(before.size, '1');
      assert.match(before.prefix || '', /^[0-9A-F]{2}$/);
      state.hold = null;
      release();
      await page.waitForFunction(() => { const o = document.getElementById('ptOverview'); return o && !o.hasAttribute('data-before-redraw'); });
      assert.deepEqual(await readGen(), before, 'the redraw put back the length and the prefix shown before the fetch');
    });

    await step(label + ': #1878 Prefix Tool: leaving the tool and coming back starts folded', async () => {
      await press(page, phone, page.locator('.tab-btn[data-tab="areas"]'));
      await page.waitForFunction(() => !document.getElementById('ptOverview'));
      await press(page, phone, page.locator('.tab-btn[data-tab="prefix-tool"]'));
      await page.waitForSelector('#ptOverviewToggle');
      assert.deepEqual(await read(), { overview: false, panel: 'none', expanded: 'false', arrow: false, focused: false });
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1878 an open Analytics list survives the 60 s refresh and theme-refresh (' + BASE + ') ===');
  try {
    for (const [label, opts] of [['1280x800', DESKTOP], ['375x560 touch', PHONE]]) {
      await foreignTrafficChecks(browser, label, opts);
      await wardrivingChecks(browser, label, opts);
      await areasChecks(browser, label, opts);
      await prefixToolChecks(browser, label, opts);
    }
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
