#!/usr/bin/env node
/**
 * E2E (#1788): Analytics → Hash Stats lists the nodes that still send with a
 * 1-byte path hash ("Still on 1-byte"), against the real server answer.
 *
 * - API: the repeaters in oneByteNodes are as many as
 *   distributionByRepeaters' 1-byte figure, without and with a window; no
 *   node is in both oneByteNodes and multiByteNodes.
 * - At 1280x800 and 375x560 (touch, cold start on Home with real taps), light
 *   and dark: the card follows the adopters and comes before Top Path Hops;
 *   the first 10 rows are the API's first 10; "Show all N" shows every row
 *   and "Show fewer" hides them again; the Suspected filter shows exactly the
 *   API's suspected nodes, is deep-linked as ?obf= and survives a reload;
 *   evidence colours come from the theme; no sideways page scroll; on touch
 *   the buttons are at least 48 px tall.
 * - Review round 2: at 375x560 and 360x640 the Role column is left out (the
 *   role stands small under the name) and Node, evidence, 1-byte adverts and
 *   Last advert lie inside the table's scroll wrapper, with no sideways swipe,
 *   also with a 30-character name (the first row's name is replaced by one in
 *   the browser); at 1280x800 the Role column is there.
 * - A switch to another tab drops ?obf=.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1788-one-byte-nodes-e2e.js
 * Optional SCREENSHOT_DIR writes one screenshot per viewport and theme.
 */
'use strict';

const assert = require('assert/strict');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=hashsizes';
const SEL = '#oneByteSection';
const API = '/api/analytics/hash-sizes';
// 30 characters and no space: it must wrap inside its cell.
const LONG_NAME = 'HilltopRepeaterAarhusNord-0001';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

const isRepeater = (n) => String(n.role || '').toLowerCase().indexOf('repeater') >= 0;
const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
const rowKeys = (page, sel) => page.$$eval(sel, (trs) => trs.map((tr) => decodeURIComponent((tr.dataset.value || '').replace('#/nodes/', ''))));
const visibleRows = (page) => page.$$eval(SEL + ' #oneByteTable tbody:not([hidden]) tr', (trs) => trs.length);

async function newPage(browser, ctxOpts, theme) {
  const ctx = await browser.newContext(ctxOpts);
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem('meshcore-theme', t);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    } catch (_) {}
  }, theme);
  // The real answer, with the first 1-byte node's name made 30 characters.
  await ctx.route((url) => url.pathname === API, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    if (Array.isArray(body.oneByteNodes) && body.oneByteNodes.length) body.oneByteNodes[0] = Object.assign({}, body.oneByteNodes[0], { name: LONG_NAME });
    return route.fulfill({ response: res, json: body });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

// #1871: every page load sends one theme-refresh about 300 ms after load,
// and Analytics draws the open tab again on it: innerHTML first, and the
// tables go into their .analytics-table-scroll wrappers in the next
// animation frame. A read made by a task between the two sees the tables
// unwrapped (the Multi-Byte Hash Adopters table 480 px wide at 375 px: page
// scrollWidth 480), a state no frame shows: the wrapping runs before that
// frame is painted (0 of ~120 painted frames per case too wide). So these
// reads are made where a frame is painted: in a ResizeObserver callback,
// which runs after the frame's animation-frame callbacks and layout, before
// paint. Shared by tableFit and paintedWidth.
const IN_PAINT = `(fn) => new Promise((resolve, reject) => {
  requestAnimationFrame(() => {
    const ro = new ResizeObserver(() => { ro.disconnect(); try { resolve(fn()); } catch (e) { reject(e); } });
    ro.observe(document.body);
  });
})`;

// Where the table's columns lie relative to its scroll wrapper.
function tableFit(page) {
  return page.evaluate(([sel, inPaint]) => (0, eval)(inPaint)(() => {
    const wrap = document.querySelector(sel + ' .analytics-table-scroll');
    const w = wrap.getBoundingClientRect();
    const inside = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= w.left - 0.5 && r.right <= w.right + 0.5; };
    const rows = Array.from(document.querySelectorAll(sel + ' #oneByteTable tbody:not([hidden]) tr'));
    const out = [];
    rows.forEach((tr, i) => {
      [[1, 'Node'], [3, 'evidence'], [4, '1-byte adverts'], [5, 'Last advert']].forEach(([n, name]) => {
        const td = tr.querySelector('td:nth-child(' + n + ')');
        if (!inside(td) || td.scrollWidth > td.clientWidth + 1) out.push('row ' + i + ' ' + name);
      });
    });
    const first = rows[0];
    const inline = first.querySelector('.one-byte-role-inline');
    return {
      swipe: wrap.scrollWidth - wrap.clientWidth,
      outside: out,
      roleColumn: getComputedStyle(document.querySelector(sel + ' th.one-byte-role-col')).display,
      roleInline: getComputedStyle(inline).display,
      roleInlineText: inline.textContent,
      roleCellText: first.querySelector('td.one-byte-role-col').textContent,
      firstName: first.querySelector('td.one-byte-name strong').textContent,
    };
  }), [SEL, IN_PAINT]);
}

// The page's width as painted, once it has been the same for 5 frames in a
// row (at least 150 ms), with what the step also measures from that frame.
// When the page is wider than the viewport, widest names the element that
// reaches furthest right with no clipping ancestor between it and <body>,
// fixed elements left out.
function paintedWidth(page, width) {
  return page.evaluate(([sel, w, inPaint]) => new Promise((resolve) => {
    const t0 = performance.now();
    let last = -1, same = 0;
    const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : '');
    // Fixed elements (the bottom nav) follow a widened page; they are not its cause.
    const skip = (e) => {
      if (getComputedStyle(e).position === 'fixed') return true;
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX !== 'visible' || cs.position === 'fixed') return true;
      }
      return false;
    };
    const widest = () => {
      let best = null;
      document.querySelectorAll('body *').forEach((e) => {
        const r = e.getBoundingClientRect();
        if (r.right > w + 1 && (!best || r.right > best.right) && !skip(e)) best = { el: name(e), in: e.parentElement ? name(e.parentElement) : '', right: Math.round(r.right), width: Math.round(r.width) };
      });
      return best;
    };
    const read = () => {
      const sw = document.documentElement.scrollWidth;
      return {
        sw,
        card: document.querySelector(sel).getBoundingClientRect().right,
        heights: Array.from(document.querySelectorAll(sel + ' [data-ob-filter], ' + sel + ' .one-byte-show-all')).map((b) => b.getBoundingClientRect().height),
        widest: sw > w + 1 ? widest() : null,
      };
    };
    const frame = () => (0, eval)(inPaint)(read).then((m) => {
      same = m.sw === last ? same + 1 : 0;
      last = m.sw;
      const ms = performance.now() - t0;
      if ((same >= 4 && ms >= 150) || ms > 5000) resolve(Object.assign(m, { settled: same >= 4, ms: Math.round(ms) }));
      else frame();
    });
    frame();
  }), [SEL, width, IN_PAINT]);
}

async function assertPhoneFit(page, label) {
  const f = await tableFit(page);
  assert.equal(f.roleColumn, 'none', label + ': Role column shown');
  assert.notEqual(f.roleInline, 'none', label + ': no role under the name');
  assert.equal(f.roleInlineText, f.roleCellText, label + ': the role under the name is not the row\'s role');
  assert.deepEqual(f.outside, [], label + ': cells outside the wrapper or clipped');
  assert.ok(f.swipe <= 1, label + ': the wrapper scrolls sideways by ' + f.swipe + ' px');
  return f;
}

const waitForCard = (page) => page.waitForSelector(SEL + ' #oneByteTable tbody tr', { timeout: 30000 });

async function checkView(browser, api, label, ctxOpts, theme) {
  const { ctx, page, errors } = await newPage(browser, ctxOpts, theme);
  const { width } = ctxOpts.viewport;
  const touch = !!ctxOpts.hasTouch;
  const press = (sel, minHeight) => (touch ? tapWhenSettled(page, sel, { minHeight: minHeight || 48 }) : page.click(sel));
  const list = api.all.oneByteNodes;
  const caps = Object.fromEntries((api.all.multiByteCapability || []).map((c) => [c.pubkey, c.status]));
  const statusOf = (pk) => caps[pk] || 'unknown';
  try {
    if (touch) {
      await step(label + ': cold start on Home, real taps More → Analytics → Hash Stats', async () => {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
        await tapWhenSettled(page, '[data-bottom-nav-tab="more"]', { minHeight: 44 });
        await tapWhenSettled(page, '[data-bottom-nav-more-route="analytics"]', { minHeight: 44 });
        await page.waitForFunction(() => { const b = document.querySelector('.tab-btn[data-tab="hashsizes"]'); return b && !b.hidden; }, null, { timeout: 15000 });
        await tapWhenSettled(page, '.tab-btn[data-tab="hashsizes"]', { minHeight: 24 });
        await waitForCard(page);
      });
    } else {
      await page.goto(BASE + HASH, { waitUntil: 'domcontentloaded' });
      await waitForCard(page);
    }

    await step(label + ': the card follows the adopters, before Top Path Hops, with the API\'s first 10 rows', async () => {
      const order = await page.evaluate((sel) => {
        const card = document.querySelector(sel);
        const h3 = Array.from(document.querySelectorAll('.analytics-card h3'));
        const adopters = h3.find((h) => h.textContent.trim() === 'Multi-Byte Hash Adopters');
        const hops = h3.find((h) => h.textContent.trim() === 'Top Path Hops');
        const after = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
        return { adoptersFirst: after(adopters, card), hopsAfter: after(card, hops), title: card.querySelector('h3').textContent.trim() };
      }, SEL);
      assert.deepEqual(order, { adoptersFirst: true, hopsAfter: true, title: 'Still on 1-byte' });
      assert.deepEqual(await page.$$eval(SEL + ' thead th', (ths) => ths.map((t) => t.textContent.trim())),
        ['Node', 'Role', 'Multi-byte evidence', '1-byte adverts', 'Last advert']);
      assert.deepEqual(await rowKeys(page, SEL + ' #oneByteTable tbody:not([hidden]) tr'), list.slice(0, 10).map((n) => n.pubkey));
      const cells = await page.$$eval(SEL + ' #oneByteTable tbody tr:first-child td', (tds) => tds.map((t) => t.textContent.trim()));
      assert.equal(cells[3], String(list[0].oneBytePackets), 'the first row\'s 1-byte adverts');
      assert.equal(await page.textContent(SEL + ' #oneByteCount'), '10 of ' + list.length);
    });

    await step(label + (width <= 640
      ? ': no Role column, the role under the name; Node, evidence, 1-byte adverts and Last advert inside the wrapper with a 30-character name'
      : ': the Role column is there, no role under the name'), async () => {
      if (width <= 640) {
        const f = await assertPhoneFit(page, 'first render');
        assert.equal(f.firstName, LONG_NAME);
      } else {
        const f = await tableFit(page);
        assert.notEqual(f.roleColumn, 'none');
        assert.equal(f.roleInline, 'none');
        assert.equal(f.firstName, LONG_NAME);
      }
    });

    await step(label + ': "Show all ' + list.length + '" shows every row, "Show fewer" hides them again', async () => {
      const btn = SEL + ' .one-byte-show-all';
      assert.equal((await page.textContent(btn)).trim(), 'Show all ' + list.length);
      await press(btn);
      await page.waitForFunction((sel) => document.querySelector(sel).getAttribute('aria-expanded') === 'true', btn);
      assert.equal(await visibleRows(page), list.length);
      assert.deepEqual(await rowKeys(page, SEL + ' #oneByteTable tbody tr'), list.map((n) => n.pubkey));
      assert.equal((await page.textContent(btn)).trim(), 'Show fewer');
      await press(btn);
      await page.waitForFunction((sel) => document.querySelector(sel).getAttribute('aria-expanded') === 'false', btn);
      assert.equal(await visibleRows(page), 10);
    });

    await step(label + ': the Suspected filter shows the API\'s suspected nodes, as ?obf=, and survives a reload', async () => {
      const want = list.filter((n) => statusOf(n.pubkey) === 'suspected').map((n) => n.pubkey);
      assert.ok(want.length > 0, 'the fixture has suspected 1-byte nodes');
      await press(SEL + ' [data-ob-filter="suspected"]');
      await page.waitForFunction((sel) => document.querySelector(sel + ' [data-ob-filter="suspected"]').getAttribute('aria-pressed') === 'true', SEL);
      const keys = async () => rowKeys(page, SEL + ' #oneByteTable tbody' + (want.length > 10 ? '' : ':not([hidden])') + ' tr');
      assert.deepEqual((await keys()).slice(0, 10), want.slice(0, 10));
      assert.equal((await hashParams(page)).obf, 'suspected');
      const label3 = await page.$eval(SEL + ' #oneByteTable tbody tr td:nth-child(3) span', (s) => s.textContent.trim());
      assert.equal(label3, 'Suspected');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForCard(page);
      assert.equal(await page.getAttribute(SEL + ' [data-ob-filter="suspected"]', 'aria-pressed'), 'true');
      assert.deepEqual((await keys()).slice(0, 10), want.slice(0, 10));
    });

    await step(label + ': evidence colours come from the theme', async () => {
      const c = await page.evaluate((sel) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--warning)';
        document.body.appendChild(probe);
        const want = getComputedStyle(probe).color;
        probe.remove();
        const got = getComputedStyle(document.querySelector(sel + ' #oneByteTable tbody tr td:nth-child(3) span')).color;
        return { want, got, theme: document.documentElement.getAttribute('data-theme') };
      }, SEL);
      assert.equal(c.got, c.want);
      assert.equal(c.theme, theme);
    });

    await step(label + ': no sideways page scroll' + (touch ? '; filter and show-all buttons at least 48 px' : ''), async () => {
      // After a filter click's redraw, not only after the first render.
      await press(SEL + ' [data-ob-filter="all"]');
      await page.waitForSelector(SEL + ' .one-byte-show-all');
      const m = await paintedWidth(page, width);
      assert.ok(m.settled, 'the page width did not settle in ' + m.ms + ' ms: last ' + m.sw + ', widest ' + JSON.stringify(m.widest));
      assert.ok(m.sw <= width + 1, 'page scrollWidth ' + m.sw + ' > ' + width + ', widest ' + JSON.stringify(m.widest));
      assert.ok(m.card <= width + 1, 'card right edge ' + m.card + ' > ' + width);
      if (touch) assert.ok(m.heights.every((h) => h >= 48), 'button heights ' + JSON.stringify(m.heights));
      if (width <= 640) await assertPhoneFit(page, 'after a filter redraw');
      if (SHOTS) {
        await page.locator(SEL).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, '1788-' + width + '-' + theme + '.png') });
      }
    });

    await step(label + ': no page errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await ctx.close();
  }
}

(async () => {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (requireChromium) {
      console.error('test-issue-1788-one-byte-nodes-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1788-one-byte-nodes-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  console.log('\n=== #1788 Hash Stats "Still on 1-byte" E2E against ' + BASE + ' ===');
  try {
    const get = async (q) => {
      const res = await fetch(BASE + '/api/analytics/hash-sizes' + q);
      assert.equal(res.status, 200, q + ': HTTP ' + res.status);
      return res.json();
    };
    const api = { all: await get(''), hour: await get('?window=1h') };

    await step('API: repeaters in oneByteNodes = distributionByRepeaters["1"], without and with a window; no node in both lists', async () => {
      for (const [q, d] of [['', api.all], ['?window=1h', api.hour]]) {
        assert.ok(Array.isArray(d.oneByteNodes), q + ': no oneByteNodes');
        assert.equal(d.oneByteNodes.filter(isRepeater).length, d.distributionByRepeaters['1'], q);
        const adopters = new Set(d.multiByteNodes.map((n) => n.pubkey));
        assert.deepEqual(d.oneByteNodes.filter((n) => adopters.has(n.pubkey)), [], q + ': a node in both lists');
      }
      assert.ok(api.all.oneByteNodes.length > 10, 'the fixture has more than 10 1-byte nodes (' + api.all.oneByteNodes.length + ')');
      const sum = (d) => d.oneByteNodes.reduce((a, n) => a + n.oneBytePackets, 0);
      assert.ok(sum(api.hour) <= sum(api.all), 'the window counts no more 1-byte adverts than all retained data');
    });

    for (const theme of ['light', 'dark']) {
      await checkView(browser, api, '1280x800 ' + theme, { viewport: { width: 1280, height: 800 } }, theme);
      await checkView(browser, api, '375x560 ' + theme, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, theme);
    }
    await checkView(browser, api, '360x640 light', { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, 'light');

    await step('a switch to another tab drops ?obf=', async () => {
      const { ctx, page } = await newPage(browser, { viewport: { width: 1280, height: 800 } }, 'light');
      try {
        await page.goto(BASE + HASH + '&obf=unknown', { waitUntil: 'domcontentloaded' });
        await waitForCard(page);
        assert.equal(await page.getAttribute(SEL + ' [data-ob-filter="unknown"]', 'aria-pressed'), 'true');
        await page.click('.tab-btn[data-tab="overview"]');
        await page.waitForFunction(() => !/tab=hashsizes/.test(location.hash));
        assert.equal((await hashParams(page)).obf, undefined);
      } finally {
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
