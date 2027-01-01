#!/usr/bin/env node
/**
 * E2E (#1788, #2052): Analytics → Hash Stats "Nodes by hash size" (which
 * replaced "Still on 1-byte" and the adopters list), against the real server
 * answer.
 *
 * - API: one typed row per advert originator; distributionByRepeaters counts
 *   exactly the repeater rows per size; the legacy lists are still there.
 * - At 1280x800 light and dark, and on touch phones at 375x560 light and dark
 *   and 360x640 (cold start on Home, real taps More → Analytics → Hash
 *   Stats): one table, before Top Path Hops; the first 10 rows are the API's
 *   first 10; the matrix, every filter button and the rows agree, also under
 *   an evidence filter (the matrix says so); a matrix tap and the filters
 *   list the API's rows; an empty result says so; a header sorts as numbers,
 *   keeps its sort through a filter tap and is deep-linked; "Show all" and
 *   "Show fewer"; a theme redraw keeps the filter and the open list (#1877);
 *   a reload keeps it all; evidence colours and icons come from the theme;
 *   no sideways page scroll; on touch every button is at least 48 px tall.
 * - On a phone: Role, Kommune, Postnummer and Last advert are left out and
 *   stand on a line under the name; every shown cell lies inside the table's
 *   scroll box, with no sideways swipe, also with a 30-character name and a
 *   long place name (the first row's are replaced in the browser). At
 *   1280x800 every column is there and the line under the name is not.
 * - A node with another role (one is added in the browser) is in the
 *   matrix's Other row and the Other role filter.
 * - A DAGI area (kommune=) stays in the URL through filters and reload, and
 *   the table lists the server's scoped answer.
 * - A switch to another tab drops the table's keys; old mbf=/obf= links open.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1788-one-byte-nodes-e2e.js
 * Optional SCREENSHOT_DIR writes one screenshot per viewport and theme.
 */
'use strict';

const assert = require('assert/strict');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { getReady } = require('./tests/e2e-api-ready');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const HASH = '/#/analytics?tab=hashsizes';
const SEL = '#hashNodesSection';
const API = '/api/analytics/hash-sizes';
// 30 characters and no space: it must wrap inside its cell.
const LONG_NAME = 'HilltopRepeaterAarhusNord-0001';
const LONG_PLACE = { kommune: { code: '0760', name: 'Ringkøbing-Skjern' }, postnummer: { code: '6950', name: 'Ringkøbing' } };
const OTHER = { pubkey: 'e2e2052' + '0'.repeat(57), name: 'Gateway E2E', role: '', hashSize: 2, evidence: 'confirmed', evidenceSource: 'advert', adverts: 1, lastAdvert: new Date().toISOString(), kommune: null, postnummer: null };
const ROLES = ['repeater', 'companion', 'room', 'sensor'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// What the page gets: the server's answer with the first row's name and
// place made long, and one node of another role added at the end.
function modify(body) {
  if (Array.isArray(body.nodes)) {
    if (body.nodes.length) body.nodes[0] = Object.assign({}, body.nodes[0], { name: LONG_NAME }, LONG_PLACE);
    body.nodes.push(Object.assign({}, OTHER));
  }
  return body;
}

// The page's filter rules, written out again: size 1–3 else unknown (0),
// one of the four roles else other, a known evidence else unknown.
const sizeOf = (n) => ([1, 2, 3].includes(n.hashSize) ? String(n.hashSize) : '0');
const roleOf = (n) => { const r = String(n.role || '').toLowerCase(); return ROLES.includes(r) ? r : 'other'; };
const evOf = (n) => (['confirmed', 'suspected', 'unknown'].includes(n.evidence) ? n.evidence : 'unknown');
const matches = (n, s) => (s.hs === 'all' || sizeOf(n) === s.hs) && (s.role === 'all' || roleOf(n) === s.role) && (s.ev === 'all' || evOf(n) === s.ev);
const filtered = (rows, s) => rows.filter((n) => matches(n, s));
const ALL = { hs: 'all', role: 'all', ev: 'all' };

const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
const rowKeys = (page) => page.$$eval(SEL + ' #hashNodesTable tbody:not([hidden]) tr', (trs) => trs.map((tr) => decodeURIComponent((tr.dataset.value || '').replace('#/nodes/', ''))));
const visibleRows = (page) => page.$$eval(SEL + ' #hashNodesTable tbody:not([hidden]) tr', (trs) => trs.length);
const waitForTable = (page) => page.waitForFunction((sel) => {
  const c = document.querySelector(sel + ' #hashNodesCount');
  return c && / of /.test(c.textContent);
}, SEL, { timeout: 30000 });

async function newPage(browser, ctxOpts, theme) {
  const ctx = await browser.newContext(ctxOpts);
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem('meshcore-theme', t);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    } catch (_) {}
  }, theme);
  await ctx.route((url) => url.pathname === API, async (route) => {
    const res = await route.fetch();
    return route.fulfill({ response: res, json: modify(await res.json()) });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}

// #1871: Analytics draws the open tab again on the theme-refresh every load
// sends; the scroll boxes go around the tables in the next animation frame.
// So reads are made where a frame is painted: in a ResizeObserver callback,
// after the frame's animation-frame callbacks and layout, before paint.
const IN_PAINT = `(fn) => new Promise((resolve, reject) => {
  requestAnimationFrame(() => {
    const ro = new ResizeObserver(() => { ro.disconnect(); try { resolve(fn()); } catch (e) { reject(e); } });
    ro.observe(document.body);
  });
})`;

// Where the shown cells lie relative to the table's scroll box, and what a
// phone shows under the name.
function tableFit(page) {
  return page.evaluate(([sel, inPaint, longName]) => (0, eval)(inPaint)(() => {
    const table = document.querySelector(sel + ' #hashNodesTable');
    const wrap = table.parentElement;
    const w = wrap.getBoundingClientRect();
    const shown = (el) => getComputedStyle(el).display !== 'none';
    const inside = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= w.left - 0.5 && r.right <= w.right + 0.5; };
    const rows = Array.from(table.querySelectorAll('tbody:not([hidden]) tr'));
    const outside = [];
    rows.forEach((tr, i) => {
      Array.from(tr.children).filter(shown).forEach((td) => {
        if (!inside(td) || td.scrollWidth > td.clientWidth + 1) outside.push('row ' + i + ' ' + td.className);
      });
    });
    const first = rows[0];
    const sub = first.querySelector('.hash-node-sub');
    return {
      wrapClass: wrap.className,
      swipe: wrap.scrollWidth - wrap.clientWidth,
      outside,
      headers: Array.from(table.querySelectorAll('thead th')).filter(shown).map((th) => th.dataset.hashSort),
      sub: shown(sub),
      subText: sub.textContent,
      subRole: sub.querySelector('.badge').textContent,
      roleCell: first.querySelector('td.hash-node-col-role').textContent,
      firstName: first.querySelector('td.hash-node-col-name strong').textContent,
      longNameRow: rows.some((tr) => tr.querySelector('td.hash-node-col-name strong').textContent === longName),
    };
  }), [SEL, IN_PAINT, LONG_NAME]);
}

// The page's width as painted, once it has been the same for 5 frames in a
// row (at least 150 ms), with the button heights of that frame. When the
// page is wider than the viewport, widest names the element that reaches
// furthest right with no clipping ancestor, fixed elements left out.
function paintedWidth(page, width) {
  return page.evaluate(([sel, w, inPaint]) => new Promise((resolve) => {
    const t0 = performance.now();
    let last = -1, same = 0;
    const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : '');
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
        if (r.right > w + 1 && (!best || r.right > best.right) && !skip(e)) best = { el: name(e), right: Math.round(r.right) };
      });
      return best;
    };
    const read = () => {
      const sw = document.documentElement.scrollWidth;
      const matrixWrap = document.querySelector(sel + ' #hashNodeMatrix').parentElement;
      return {
        sw,
        card: document.querySelector(sel).getBoundingClientRect().right,
        matrixSwipe: matrixWrap.scrollWidth - matrixWrap.clientWidth,
        clippedHeaders: Array.from(document.querySelectorAll(sel + ' #hashNodeMatrix th')).filter((th) => th.scrollWidth > th.clientWidth + 1).map((th) => th.textContent),
        heights: Array.from(document.querySelectorAll(sel + ' [data-hash-filter], ' + sel + ' .hash-node-matrix-cell, ' + sel + ' #hashNodesShowAll:not([hidden])')).map((b) => [b.textContent.trim(), b.getBoundingClientRect().height]),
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
  assert.equal(f.wrapClass, 'analytics-table-scroll', label + ': the table is not in its scroll box');
  assert.deepEqual(f.headers, ['name', 'hashSize', 'evidence', 'adverts'], label + ': shown columns');
  assert.ok(f.sub, label + ': no line under the name');
  assert.equal(f.subRole, f.roleCell, label + ': the role under the name is not the row\'s role');
  assert.deepEqual(f.outside, [], label + ': cells outside the scroll box or clipped');
  assert.ok(f.swipe <= 1, label + ': the scroll box scrolls sideways by ' + f.swipe + ' px');
  return f;
}

// Every count the page shows, against the rows the test computes itself:
// each filter button (its own axis under the other two filters) and each
// matrix cell (size and role under the evidence filter), with the matrix's
// aria-label and note naming the evidence filter.
async function assertCountsAgree(page, rows, s, label) {
  const dom = await page.evaluate((sel) => ({
    buttons: Array.from(document.querySelectorAll(sel + ' [data-hash-filter]')).map((b) => ({ axis: b.dataset.hashFilter, value: b.dataset.value, count: b.querySelector('.hash-node-count').textContent, pressed: b.getAttribute('aria-pressed') })),
    cells: Array.from(document.querySelectorAll(sel + ' .hash-node-matrix-cell')).map((b) => ({ role: b.dataset.hashRole, size: b.dataset.hashSize, text: b.textContent, label: b.getAttribute('aria-label'), pressed: b.getAttribute('aria-pressed') })),
    note: document.querySelector(sel + ' #hashNodeMatrixNote').textContent,
  }), SEL);
  for (const b of dom.buttons) {
    const want = filtered(rows, Object.assign({}, s, { [b.axis]: b.value })).length;
    assert.equal(b.count, '(' + want.toLocaleString('en-US') + ')', label + ': button ' + b.axis + '=' + b.value);
    assert.equal(b.pressed, String(s[b.axis] === b.value), label + ': aria-pressed of ' + b.axis + '=' + b.value);
  }
  assert.equal(dom.cells.length, 20, label + ': four roles and Other, four sizes');
  for (const c of dom.cells) {
    const want = filtered(rows, { hs: c.size, role: c.role, ev: s.ev }).length;
    assert.equal(c.text, String(want), label + ': cell ' + c.role + '/' + c.size);
    assert.ok(c.label.indexOf(': ' + want + (want === 1 ? ' node' : ' nodes')) > 0, label + ': aria-label ' + c.label);
    assert.equal(c.label.indexOf('with ' + s.ev + ' evidence') >= 0, s.ev !== 'all', label + ': aria-label says the evidence filter: ' + c.label);
    assert.equal(c.pressed, String(s.hs === c.size && s.role === c.role), label + ': aria-pressed of cell ' + c.role + '/' + c.size);
  }
  if (s.ev === 'all') assert.match(dom.note, /include every evidence/, label + ': note');
  else assert.match(dom.note, new RegExp('follow the evidence filter: only nodes with ' + s.ev + ' evidence'), label + ': note');
  const sum = dom.cells.reduce((a, c) => a + Number(c.text), 0);
  assert.equal(sum, filtered(rows, Object.assign({}, ALL, { ev: s.ev })).length, label + ': the matrix leaves nodes out');
}

async function checkView(browser, apiRows, label, ctxOpts, theme, area) {
  const { ctx, page, errors } = await newPage(browser, ctxOpts, theme);
  const { width } = ctxOpts.viewport;
  const touch = !!ctxOpts.hasTouch;
  const phone = width <= 640;
  const press = (sel, minHeight) => (touch ? tapWhenSettled(page, sel, { minHeight: minHeight || 48 }) : page.click(sel));
  const rows = apiRows;
  let state = Object.assign({}, ALL);
  try {
    if (touch && !area) {
      await step(label + ': cold start on Home, real taps More → Analytics → Hash Stats', async () => {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
        await tapWhenSettled(page, '[data-bottom-nav-tab="more"]', { minHeight: 44 });
        await tapWhenSettled(page, '[data-bottom-nav-more-route="analytics"]', { minHeight: 44 });
        await page.waitForFunction(() => { const b = document.querySelector('.tab-btn[data-tab="hashsizes"]'); return b && !b.hidden; }, null, { timeout: 15000 });
        await tapWhenSettled(page, '.tab-btn[data-tab="hashsizes"]', { minHeight: 24 });
        await waitForTable(page);
      });
    } else {
      await page.goto(BASE + HASH + (area ? '&kommune=' + encodeURIComponent(area) : ''), { waitUntil: 'domcontentloaded' });
      await waitForTable(page);
    }

    await step(label + ': one table before Top Path Hops, no old tables, the API\'s first 10 rows', async () => {
      const order = await page.evaluate((sel) => {
        const card = document.querySelector(sel);
        const hops = Array.from(document.querySelectorAll('.analytics-card h3')).find((h) => h.textContent.trim() === 'Top Path Hops');
        return { hopsAfter: !!(hops && (card.compareDocumentPosition(hops) & Node.DOCUMENT_POSITION_FOLLOWING)), title: card.querySelector('h3').textContent.trim(), old: document.querySelectorAll('#oneByteTable, #mbAdoptersTable').length };
      }, SEL);
      assert.deepEqual(order, { hopsAfter: true, title: 'Nodes by hash size', old: 0 });
      assert.deepEqual(await rowKeys(page), rows.slice(0, 10).map((n) => n.pubkey));
      assert.equal((await page.textContent(SEL + ' #hashNodesCount')).trim(), Math.min(rows.length, 10) + ' of ' + rows.length);
      if (area) assert.equal((await hashParams(page)).kommune, area);
    });

    await step(label + (phone
      ? ': Role, Kommune, Postnummer and Last advert under the name; every shown cell inside the scroll box, no swipe, with a 30-character name'
      : ': every column shown, nothing under the name'), async () => {
      if (phone) {
        const f = await assertPhoneFit(page, 'first render');
        if (!area) {
          assert.equal(f.firstName, LONG_NAME);
          assert.ok(f.subText.indexOf('Ringkøbing-Skjern') >= 0 && f.subText.indexOf('6950 Ringkøbing') >= 0 && /Last advert /.test(f.subText), 'line under the name: ' + f.subText);
        }
      } else {
        const f = await tableFit(page);
        assert.deepEqual(f.headers, ['name', 'role', 'hashSize', 'evidence', 'kommune', 'postnummer', 'adverts', 'lastAdvert']);
        assert.equal(f.sub, false);
        assert.ok(f.swipe <= 1, 'desktop table scrolls by ' + f.swipe);
        if (!area) assert.equal(f.firstName, LONG_NAME);
      }
    });

    await step(label + ': the matrix and every filter button count the rows', async () => {
      await assertCountsAgree(page, rows, state, 'first render');
    });

    if (rows.some((n) => roleOf(n) === 'repeater' && sizeOf(n) === '1')) {
      await step(label + ': tapping the repeater/1-byte cell lists the API\'s 1-byte repeaters, and the cell said how many', async () => {
        const cell = SEL + ' .hash-node-matrix-cell[data-hash-role="repeater"][data-hash-size="1"]';
        const said = Number(await page.textContent(cell));
        await press(cell);
        state = { hs: '1', role: 'repeater', ev: 'all' };
        await page.waitForFunction((c) => document.querySelector(c).getAttribute('aria-pressed') === 'true', cell);
        const p = await hashParams(page);
        assert.equal(p.hs, '1'); assert.equal(p.role, 'repeater');
        const want = filtered(rows, state);
        assert.equal(want.length, said);
        assert.deepEqual(await rowKeys(page), want.slice(0, 10).map((n) => n.pubkey));
        assert.equal((await page.textContent(SEL + ' #hashNodesCount')).trim(), Math.min(want.length, 10) + ' of ' + want.length);
      });

      await step(label + ': the Suspected filter combines with the cell; the matrix counts under it and says so', async () => {
        await press(SEL + ' [data-hash-filter="ev"][data-value="suspected"]');
        state.ev = 'suspected';
        await page.waitForFunction((sel) => document.querySelector(sel + ' [data-hash-filter="ev"][data-value="suspected"]').getAttribute('aria-pressed') === 'true', SEL);
        assert.equal((await hashParams(page)).ev, 'suspected');
        const want = filtered(rows, state);
        assert.ok(want.length > 0, 'the fixture has suspected 1-byte repeaters');
        assert.deepEqual(await rowKeys(page), want.slice(0, 10).map((n) => n.pubkey));
        assert.equal(Number(await page.textContent(SEL + ' .hash-node-matrix-cell[aria-pressed="true"]')), want.length, 'the pressed cell is not the row count');
        await assertCountsAgree(page, rows, state, 'repeater/1-byte/suspected');
      });

      await step(label + ': evidence colours and icons come from the theme', async () => {
        const c = await page.evaluate((sel) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--warning)';
          document.body.appendChild(probe);
          const want = getComputedStyle(probe).color;
          probe.remove();
          const ev = document.querySelector(sel + ' #hashNodesTable tbody tr td.hash-node-col-evidence .hash-node-evidence');
          return { want, got: getComputedStyle(ev).color, text: ev.textContent.trim(), icon: !!ev.querySelector('svg.ph-icon use[href$="#ph-warning"]'), theme: document.documentElement.getAttribute('data-theme') };
        }, SEL);
        assert.deepEqual(c, { want: c.want, got: c.want, text: 'Suspected', icon: true, theme });
      });

      await step(label + ': an empty result says so and hides "Show all"', async () => {
        await press(SEL + ' [data-hash-filter="ev"][data-value="confirmed"]');
        state.ev = 'confirmed';
        const want = filtered(rows, state);
        assert.equal(want.length, 0, 'the fixture has no confirmed 1-byte repeater');
        await page.waitForSelector(SEL + ' #hashNodesEmpty:not([hidden])');
        assert.equal((await page.textContent(SEL + ' #hashNodesEmpty')).trim(), 'No nodes match these filters.');
        assert.equal(await page.isVisible(SEL + ' #hashNodesShowAll'), false);
        assert.equal(await visibleRows(page), 0);
        await assertCountsAgree(page, rows, state, 'empty');
      });

      await step(label + ': All on each filter lists every row again', async () => {
        for (const axis of ['hs', 'role', 'ev']) await press(SEL + ' [data-hash-filter="' + axis + '"][data-value="all"]');
        state = Object.assign({}, ALL);
        await page.waitForFunction((sel) => document.querySelector(sel + ' [data-hash-filter="ev"][data-value="all"]').getAttribute('aria-pressed') === 'true', SEL);
        assert.deepEqual(await rowKeys(page), rows.slice(0, 10).map((n) => n.pubkey));
        const p = await hashParams(page);
        assert.equal(p.hs, undefined); assert.equal(p.role, undefined); assert.equal(p.ev, undefined);
      });
    }

    await step(label + ': the Other row and filter list the node with another role', async () => {
      const cell = SEL + ' .hash-node-matrix-cell[data-hash-role="other"][data-hash-size="2"]';
      const want = filtered(rows, { hs: 'all', role: 'other', ev: 'all' });
      assert.equal(await page.textContent(SEL + ' [data-hash-filter="role"][data-value="other"] .hash-node-count'), '(' + want.length + ')');
      if (!want.length) return;
      await press(cell);
      await page.waitForFunction((c) => document.querySelector(c).getAttribute('aria-pressed') === 'true', cell);
      assert.deepEqual(await rowKeys(page), filtered(rows, { hs: '2', role: 'other', ev: 'all' }).map((n) => n.pubkey));
      assert.equal((await hashParams(page)).role, 'other');
      await press(SEL + ' [data-hash-filter="role"][data-value="all"]');
      await press(SEL + ' [data-hash-filter="hs"][data-value="all"]');
      await page.waitForFunction((sel) => document.querySelector(sel + ' [data-hash-filter="hs"][data-value="all"]').getAttribute('aria-pressed') === 'true', SEL);
    });

    await step(label + ': Adverts sorts as numbers, descending first; a filter tap keeps the sort; the URL holds it', async () => {
      const th = SEL + ' th[data-hash-sort="adverts"]';
      await press(th, 24);
      await page.waitForFunction((t) => document.querySelector(t).getAttribute('aria-sort') === 'descending', th);
      const byAdverts = (list) => list.map((n, i) => ({ n, i })).sort((a, b) => (b.n.adverts - a.n.adverts) || (a.i - b.i)).map((x) => x.n.pubkey);
      assert.deepEqual(await rowKeys(page), byAdverts(rows).slice(0, 10));
      let p = await hashParams(page);
      assert.equal(p.hssort, 'adverts'); assert.equal(p.hsdir, 'desc');
      await press(SEL + ' [data-hash-filter="hs"][data-value="1"]');
      await page.waitForFunction((sel) => document.querySelector(sel + ' [data-hash-filter="hs"][data-value="1"]').getAttribute('aria-pressed') === 'true', SEL);
      assert.equal(await page.getAttribute(th, 'aria-sort'), 'descending', 'the filter tap lost the sort');
      assert.deepEqual(await rowKeys(page), byAdverts(filtered(rows, { hs: '1', role: 'all', ev: 'all' })).slice(0, 10));
      await press(th, 24);
      await page.waitForFunction((t) => document.querySelector(t).getAttribute('aria-sort') === 'ascending', th);
      p = await hashParams(page);
      assert.equal(p.hssort, 'adverts'); assert.equal(p.hsdir, undefined, 'the default direction is in the URL');
      await press(SEL + ' [data-hash-filter="hs"][data-value="all"]');
      await press(th, 24);
      await page.waitForFunction((t) => document.querySelector(t).getAttribute('aria-sort') === 'descending', th);
    });

    const many = rows.length > 10;
    if (many) {
      await step(label + ': "Show all ' + rows.length + '" shows every row, "Show fewer" hides them again', async () => {
        const btn = SEL + ' #hashNodesShowAll';
        assert.equal((await page.textContent(btn)).trim(), 'Show all ' + rows.length);
        await press(btn);
        await page.waitForFunction((b) => document.querySelector(b).getAttribute('aria-expanded') === 'true', btn);
        assert.equal(await visibleRows(page), rows.length);
        assert.equal((await page.textContent(btn)).trim(), 'Show fewer');
        await press(btn);
        await page.waitForFunction((b) => document.querySelector(b).getAttribute('aria-expanded') === 'false', btn);
        assert.equal(await visibleRows(page), 10);
      });

      await step(label + ': a theme redraw keeps the filter, the sort and the open list (#1877)', async () => {
        await press(SEL + ' [data-hash-filter="role"][data-value="repeater"]');
        const btn = SEL + ' #hashNodesShowAll';
        const want = filtered(rows, { hs: 'all', role: 'repeater', ev: 'all' });
        assert.ok(want.length > 10, 'more than 10 repeaters');
        await press(btn);
        await page.waitForFunction((b) => document.querySelector(b).getAttribute('aria-expanded') === 'true', btn);
        await page.evaluate((sel) => { document.querySelector(sel).dataset.e2eOld = '1'; window.dispatchEvent(new CustomEvent('theme-refresh')); }, SEL);
        await page.waitForFunction((sel) => { const s = document.querySelector(sel); return s && !s.dataset.e2eOld; }, SEL);
        await waitForTable(page);
        assert.equal(await page.getAttribute(btn, 'aria-expanded'), 'true', 'the redraw folded the list');
        assert.equal(await visibleRows(page), want.length);
        assert.equal(await page.getAttribute(SEL + ' [data-hash-filter="role"][data-value="repeater"]', 'aria-pressed'), 'true');
        assert.equal(await page.getAttribute(SEL + ' th[data-hash-sort="adverts"]', 'aria-sort'), 'descending');
      });

      await step(label + ': a reload keeps the filter and the sort' + (area ? ' and the area' : '') + ', folded', async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForTable(page);
        const p = await hashParams(page);
        assert.equal(p.role, 'repeater'); assert.equal(p.hssort, 'adverts');
        if (area) assert.equal(p.kommune, area);
        assert.equal(await page.getAttribute(SEL + ' [data-hash-filter="role"][data-value="repeater"]', 'aria-pressed'), 'true');
        assert.equal(await visibleRows(page), 10);
        await press(SEL + ' [data-hash-filter="role"][data-value="all"]');
      });
    } else {
      await step(label + ': ' + rows.length + ' rows: no "Show all"; filters keep the area through a reload', async () => {
        assert.equal(await page.isVisible(SEL + ' #hashNodesShowAll'), false);
        if (!rows.length) assert.equal(await page.isVisible(SEL + ' #hashNodesEmpty'), true);
        await press(SEL + ' [data-hash-filter="hs"][data-value="1"]');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForTable(page);
        const p = await hashParams(page);
        assert.equal(p.hs, '1');
        if (area) assert.equal(p.kommune, area);
        await press(SEL + ' [data-hash-filter="hs"][data-value="all"]');
      });
    }

    await step(label + ': no sideways page scroll, matrix headers whole' + (touch ? ', every button at least 48 px' : ''), async () => {
      await page.waitForFunction((sel) => document.querySelector(sel + ' [data-hash-filter="role"][data-value="all"]').getAttribute('aria-pressed') === 'true', SEL);
      const m = await paintedWidth(page, width);
      assert.ok(m.settled, 'the page width did not settle in ' + m.ms + ' ms: last ' + m.sw + ', widest ' + JSON.stringify(m.widest));
      assert.ok(m.sw <= width + 1, 'page scrollWidth ' + m.sw + ' > ' + width + ', widest ' + JSON.stringify(m.widest));
      assert.ok(m.card <= width + 1, 'card right edge ' + m.card + ' > ' + width);
      assert.ok(m.matrixSwipe <= 1, 'the matrix scrolls sideways by ' + m.matrixSwipe);
      assert.deepEqual(m.clippedHeaders, [], 'clipped matrix headers');
      if (touch) assert.deepEqual(m.heights.filter((h) => h[1] < 48), [], 'buttons under 48 px');
      if (phone) await assertPhoneFit(page, 'after the redraws');
      if (SHOTS) {
        await page.locator(SEL).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, '2052-' + width + '-' + theme + (area ? '-dagi' : '') + '.png') });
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

  console.log('\n=== #1788/#2052 Hash Stats "Nodes by hash size" E2E against ' + BASE + ' ===');
  try {
    const get = async (q) => JSON.parse(await getReady(BASE, API + q));
    const all = await get('');
    const hour = await get('?window=1h');
    const placed = (all.nodes || []).find((n) => n.kommune && n.kommune.code);
    const area = placed ? placed.kommune.code : '0751';
    const scoped = await get('?kommune=' + encodeURIComponent(area));

    await step('API: one typed row per node, distributionByRepeaters counts exactly the repeater rows, legacy lists kept', async () => {
      for (const [q, d] of [['', all], ['?window=1h', hour], ['?kommune=' + area, scoped]]) {
        assert.ok(Array.isArray(d.nodes), q + ': no nodes');
        assert.ok(Array.isArray(d.oneByteNodes) && Array.isArray(d.multiByteNodes), q + ': legacy lists');
        for (const n of d.nodes) {
          for (const k of ['pubkey', 'name', 'role', 'hashSize', 'evidence', 'evidenceSource', 'adverts', 'lastAdvert', 'kommune', 'postnummer']) assert.ok(Object.hasOwn(n, k), q + ': ' + k + ' missing');
        }
        assert.equal(new Set(d.nodes.map((n) => n.pubkey)).size, d.nodes.length, q + ': a node twice');
        const want = { 1: 0, 2: 0, 3: 0 };
        d.nodes.filter((n) => /repeater/i.test(n.role)).forEach((n) => { want[n.hashSize] = (want[n.hashSize] || 0) + 1; });
        assert.deepEqual(d.distributionByRepeaters, want, q + ': distributionByRepeaters');
      }
      assert.ok(all.nodes.length > 10, 'the fixture has more than 10 nodes (' + all.nodes.length + ')');
      const sum = (d) => d.nodes.reduce((a, n) => a + n.adverts, 0);
      assert.ok(sum(hour) <= sum(all), 'the window counts no more adverts than all retained data');
      assert.deepEqual(scoped.nodes.filter((n) => !all.nodes.some((m) => m.pubkey === n.pubkey)), [], 'the area lists a node the unscoped answer does not');
    });

    const rowsAll = modify(JSON.parse(JSON.stringify(all))).nodes;
    const rowsScoped = modify(JSON.parse(JSON.stringify(scoped))).nodes;
    const phoneOpts = (w, h) => ({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    for (const theme of ['light', 'dark']) {
      await checkView(browser, rowsAll, '1280x800 ' + theme, { viewport: { width: 1280, height: 800 } }, theme);
      await checkView(browser, rowsAll, '375x560 ' + theme, phoneOpts(375, 560), theme);
    }
    await checkView(browser, rowsAll, '360x640 light', phoneOpts(360, 640), 'light');
    await checkView(browser, rowsScoped, '1280x800 dark kommune=' + area, { viewport: { width: 1280, height: 800 } }, 'dark', area);
    await checkView(browser, rowsScoped, '375x560 light kommune=' + area, phoneOpts(375, 560), 'light', area);

    await step('a switch to another tab drops the table\'s keys; old mbf=/obf= links open', async () => {
      const { ctx, page, errors } = await newPage(browser, { viewport: { width: 1280, height: 800 } }, 'light');
      try {
        await page.goto(BASE + HASH + '&hs=1&role=repeater&ev=unknown&hssort=adverts&hsdir=desc', { waitUntil: 'domcontentloaded' });
        await waitForTable(page);
        assert.equal(await page.getAttribute(SEL + ' [data-hash-filter="ev"][data-value="unknown"]', 'aria-pressed'), 'true');
        await page.click('.tab-btn[data-tab="overview"]');
        await page.waitForFunction(() => !/tab=hashsizes/.test(location.hash));
        const p = await hashParams(page);
        for (const k of ['hs', 'role', 'ev', 'hssort', 'hsdir']) assert.equal(p[k], undefined, k);
        await page.goto(BASE + HASH + '&mbf=confirmed&obf=suspected', { waitUntil: 'domcontentloaded' });
        await waitForTable(page);
        assert.equal(await page.locator('#hashNodesTable').count(), 1);
        const q = await hashParams(page);
        assert.equal(q.mbf, undefined); assert.equal(q.obf, undefined);
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
