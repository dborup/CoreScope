#!/usr/bin/env node
/* #1711 — Packets: a failed first load draws the page (filters and an empty
 * table) with a message and "Try again"; a 429 tries again by itself once,
 * after Retry-After; a later failed load keeps the rows shown; a partial
 * answer says so quietly until the next complete one; and Compare's error
 * text (it holds the request path with two long keys) wraps on a phone.
 *
 * Only the list request (/api/packets?…) is routed: it fails while the test
 * says so (429 with Retry-After: 1, 500, or a dropped connection), otherwise
 * the real server answers. The pure decisions are unit-tested in
 * test-issue-1711-packets-load-status.js.
 *
 * At 1280x800 (mouse) and 375x560 (touch, taps), for 429, 500 and a network
 * error, cold start on #/packets and the deep link #/packets?hash=<hash>:
 *   - the filter bar (or, on a phone, its navbar Filters button), the empty
 *     table, the message with "Try again" on screen, no sideways scroll;
 *   - 429: first "busy, trying again in 1 s", exactly one automatic retry,
 *     then the button;
 *   - after "Try again" succeeds: the line is gone and the list shows the
 *     same count as a normal load (the deep link: only that hash).
 * Plus, at both sizes: a first 429 followed by a good answer fills the list
 * without a click; a time-window change that fails keeps the rows; a partial
 * answer shows the line and the next complete answer takes it away; a normal
 * load asks for the list once.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const DESKTOP = { name: '1280x800', opts: { viewport: { width: 1280, height: 800 } } };
const PHONE = { name: '375x560', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } };

let browser;

// A page whose /api/packets list request goes through `ctl`:
//   ctl.fail = null | 429 | 500 | 'network'; ctl.failTimes = how many to fail
//   (Infinity by default); ctl.partial = add partial:true to real answers.
async function newPage(vp) {
  const ctx = await browser.newContext(vp.opts);
  await ctx.addInitScript(() => {
    try {
      if (sessionStorage.getItem('e2e-1711-init')) return;
      sessionStorage.setItem('e2e-1711-init', '1');
      localStorage.setItem('meshcore-time-window', '180');
    } catch (_) {}
  });
  const page = await ctx.newPage();
  const ctl = { fail: null, failTimes: Infinity, partial: false, listRequests: [] };
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.route((url) => url.pathname === '/api/packets', async (route) => {
    ctl.listRequests.push({ url: route.request().url(), at: Date.now() });
    if (ctl.fail && ctl.failTimes > 0) {
      ctl.failTimes--;
      if (ctl.fail === 'network') return route.abort('failed');
      if (ctl.fail === 429) {
        return route.fulfill({ status: 429, headers: { 'Retry-After': '1', 'Content-Type': 'application/json' },
          body: '{"error":"too many packet history queries at once","retryAfter":1}' });
      }
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"database is locked"}' });
    }
    if (!ctl.partial) return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.partial = true;
    return route.fulfill({ response: res, json: body });
  });
  return { page, ctl };
}

async function tapOrClick(page, vp, sel) {
  const el = await page.waitForSelector(sel, { state: 'visible', timeout: 10000 });
  await el.scrollIntoViewIfNeeded({ timeout: 2000 });
  const b = await el.boundingBox();
  assert(b && b.width > 0, 'no box for ' + sel);
  if (vp === PHONE) await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  else await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  return b;
}

function waitLoaded(page) {
  return page.waitForSelector('#pktLeft[data-loaded="true"]', { timeout: 20000 });
}

// The page now: the line, the filters, the rows and the width.
function stateNow() {
  const st = document.getElementById('packetsLoadStatus');
  const btn = document.getElementById('packetsLoadRetry');
  const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height }; };
  const vis = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const count = document.querySelector('#pktLeft .page-header .count');
  return {
    lineShown: !!st && !st.hidden && vis(st), kind: st ? st.dataset.kind || null : null,
    role: st ? st.getAttribute('role') : null, text: st ? st.textContent : '',
    button: btn ? { box: box(btn), shown: vis(btn), disabled: btn.disabled } : null,
    timeWindow: vis(document.getElementById('fTimeWindow')),
    filtersMirror: vis(document.querySelector('.filter-toggle-btn-mirror')),
    table: vis(document.getElementById('pktTable')),
    rows: document.querySelectorAll('#pktBody tr[data-hash]').length,
    hashes: Array.from(new Set(Array.from(document.querySelectorAll('#pktBody tr[data-hash]')).map((r) => r.dataset.hash))),
    emptyText: (document.querySelector('#pktBody td.text-muted') || {}).textContent || '',
    count: count ? count.textContent : null,
    sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth, iw: innerWidth, ih: innerHeight,
  };
}

async function waitFor(page, pred, arg, label, timeout) {
  try { await page.waitForFunction(pred, arg, { timeout: timeout || 10000 }); }
  catch (e) { throw new Error(label + ': ' + JSON.stringify(await page.evaluate(stateNow))); }
}

function assertNoSideways(s, vp, label) {
  const w = vp.opts.viewport.width;
  assert(s.sw <= w && s.bw <= w, label + ': sideways scroll ' + JSON.stringify({ sw: s.sw, bw: s.bw, w }));
}

function assertFailedPage(s, vp, label) {
  assert(s.table, label + ': no table ' + JSON.stringify(s));
  if (vp === PHONE) assert(s.filtersMirror, label + ': no Filters button on the phone ' + JSON.stringify(s));
  else assert(s.timeWindow, label + ': no filter bar ' + JSON.stringify(s));
  assert(s.lineShown && s.kind === 'failed' && s.role === 'alert', label + ': no failed line ' + JSON.stringify(s));
  assert(/could not be loaded/i.test(s.text), label + ': text ' + s.text);
  assert(!/\/packets|API \d/.test(s.text), label + ': the text carries the request ' + s.text);
  assert(s.rows === 0 && /No packets loaded/.test(s.emptyText), label + ': empty table ' + JSON.stringify(s));
  const b = s.button && s.button.box;
  assert(s.button && s.button.shown && b.left >= 0 && b.right <= s.iw && b.top >= 0 && b.bottom <= s.ih, label + ': Try again not on screen ' + JSON.stringify(s.button));
  if (vp === PHONE) assert(b.h >= 44, label + ': tap target ' + b.h);
  assertNoSideways(s, vp, label);
}

// The count a normal load shows for a route, measured once per size.
const normalCounts = {};
async function normalCount(vp, route) {
  const key = vp.name + ' ' + route;
  if (normalCounts[key]) return normalCounts[key];
  const { page, ctl } = await newPage(vp);
  await page.goto(BASE + '/' + route, { waitUntil: 'load' });
  await waitLoaded(page);
  await waitFor(page, () => document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, key + ' normal rows');
  const s = await page.evaluate(stateNow);
  assert(!s.lineShown, key + ': a normal load shows the line ' + s.text);
  assert(ctl.listRequests.length === 1, key + ': a normal load asked for the list ' + ctl.listRequests.length + ' times');
  normalCounts[key] = { count: s.count, hashes: s.hashes };
  await page.context().close();
  return normalCounts[key];
}

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });

  // A real hash for the deep link.
  const probe = await (await fetch(BASE + '/api/packets?limit=5&groupByHash=true')).json();
  const HASH = probe.packets && probe.packets[0] && probe.packets[0].hash;
  if (!HASH) { console.log('  ❌ no packets in the server to link to'); process.exit(1); }

  for (const vp of [DESKTOP, PHONE]) {
    for (const fail of [429, 500, 'network']) {
      for (const route of ['#/packets', '#/packets?hash=' + HASH]) {
        await test(vp.name + ' ' + fail + ' on ' + route + ': filters, message, Try again; after it the list is as usual', async () => {
          const normal = await normalCount(vp, route);
          const { page, ctl } = await newPage(vp);
          ctl.fail = fail;
          await page.goto(BASE + '/' + route, { waitUntil: 'load' });
          await waitLoaded(page);
          if (fail === 429) {
            await waitFor(page, () => { const s = document.getElementById('packetsLoadStatus'); return s && !s.hidden && s.dataset.kind; }, null, 'busy line');
            const busy = await page.evaluate(stateNow);
            assert(busy.kind === 'busy' && busy.role === 'status' && /busy/i.test(busy.text) && /1 s/.test(busy.text) && !busy.button, 'busy line ' + JSON.stringify(busy));
            assertNoSideways(busy, vp, 'busy');
          }
          await waitFor(page, () => { const s = document.getElementById('packetsLoadStatus'); return s && s.dataset.kind === 'failed'; }, null, 'failed line', 15000);
          const s = await page.evaluate(stateNow);
          assertFailedPage(s, vp, 'failed');
          const want = fail === 429 ? 2 : 1;
          await page.waitForTimeout(fail === 429 ? 1500 : 300); // no further automatic retry
          assert(ctl.listRequests.length === want, 'list requests before Try again: ' + ctl.listRequests.length + ', want ' + want);
          if (fail === 429) {
            const gap = ctl.listRequests[1].at - ctl.listRequests[0].at;
            assert(gap >= 900, 'the retry did not wait for Retry-After: ' + gap + ' ms');
          }
          if (route.includes('hash=')) {
            const v = await page.inputValue('#fHash').catch(() => null);
            assert(v === HASH, 'the deep link hash is kept in the filter: ' + v);
          }
          ctl.fail = null;
          await tapOrClick(page, vp, '#packetsLoadRetry');
          await waitFor(page, () => document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, 'rows after Try again');
          const ok = await page.evaluate(stateNow);
          assert(!ok.lineShown, 'the line stays after a good answer ' + JSON.stringify(ok));
          assert(ok.count === normal.count, 'count after Try again ' + ok.count + ', a normal load ' + normal.count);
          if (route.includes('hash=')) assert(ok.hashes.length === 1 && ok.hashes[0] === HASH, 'deep link rows ' + JSON.stringify(ok.hashes));
          assertNoSideways(ok, vp, 'after Try again');
          assert(ctl.listRequests.length === want + 1, 'Try again asked ' + (ctl.listRequests.length - want) + ' times');
          assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
          await page.context().close();
        });
      }
    }

    await test(vp.name + ' a first 429, then a good answer: the list fills without a click', async () => {
      const normal = await normalCount(vp, '#/packets');
      const { page, ctl } = await newPage(vp);
      ctl.fail = 429; ctl.failTimes = 1;
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitFor(page, () => document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, 'rows after the automatic retry');
      const s = await page.evaluate(stateNow);
      assert(!s.lineShown && s.count === normal.count, 'after the automatic retry ' + JSON.stringify({ line: s.text, count: s.count, normal: normal.count }));
      assert(ctl.listRequests.length === 2, 'list requests ' + ctl.listRequests.length);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' a time-window change that fails keeps the rows; Try again updates them', async () => {
      const { page, ctl } = await newPage(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitLoaded(page);
      await waitFor(page, () => document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, 'first rows');
      const before = await page.evaluate(stateNow);
      ctl.fail = 500;
      if (vp === PHONE) await tapOrClick(page, vp, '.filter-toggle-btn-mirror');
      await page.waitForSelector('#fTimeWindow', { state: 'visible' });
      if (vp === PHONE) await tapOrClick(page, vp, '#fTimeWindow'); // a real tap on the field first
      await page.selectOption('#fTimeWindow', '60');
      await waitFor(page, () => { const s = document.getElementById('packetsLoadStatus'); return s && s.dataset.kind === 'failed'; }, null, 'failed line after the change');
      const s = await page.evaluate(stateNow);
      assert(s.rows === before.rows && s.count === before.count && JSON.stringify(s.hashes) === JSON.stringify(before.hashes), 'rows changed ' + JSON.stringify({ before: before.count, now: s.count, rows: [before.rows, s.rows] }));
      assert(/could not be updated/i.test(s.text) && s.role === 'alert', 'text ' + s.text);
      const b = s.button && s.button.box;
      assert(s.button && s.button.shown && b.left >= 0 && b.right <= s.iw, 'Try again ' + JSON.stringify(s.button));
      assertNoSideways(s, vp, 'later failure');
      ctl.fail = null;
      await tapOrClick(page, vp, '#packetsLoadRetry');
      await waitFor(page, () => document.getElementById('packetsLoadStatus').hidden, null, 'line gone after Try again');
      assert(ctl.listRequests.length === 3, 'list requests ' + ctl.listRequests.length);
      assert(new URL(ctl.listRequests[2].url).searchParams.get('since'), 'the retry asks for the new window');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' partial: the line shows, and the next complete answer takes it away', async () => {
      const { page, ctl } = await newPage(vp);
      ctl.partial = true;
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitLoaded(page);
      await waitFor(page, () => { const s = document.getElementById('packetsLoadStatus'); return s && s.dataset.kind === 'partial' && !s.hidden; }, null, 'partial line');
      const s = await page.evaluate(stateNow);
      assert(s.role === 'status' && /older packets could not be read/i.test(s.text) && !s.button, 'partial line ' + JSON.stringify(s));
      assert(s.rows > 0, 'rows with a partial answer');
      assertNoSideways(s, vp, 'partial');
      ctl.partial = false;
      if (vp === PHONE) await tapOrClick(page, vp, '.filter-toggle-btn-mirror');
      await page.waitForSelector('#fTimeWindow', { state: 'visible' });
      await page.selectOption('#fTimeWindow', '60');
      await waitFor(page, () => document.getElementById('packetsLoadStatus').hidden, null, 'line gone with a complete answer');
      assert(ctl.listRequests.length === 2, 'list requests ' + ctl.listRequests.length);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  await test('375x560 Compare: a failed comparison\'s error text wraps (no sideways scroll)', async () => {
    const obs = (await (await fetch(BASE + '/api/observers')).json()).observers || [];
    assert(obs.length >= 2, 'two observers in the fixture');
    const ctx = await browser.newContext(PHONE.opts);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.route((url) => url.pathname === '/api/packets', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }));
    await page.goto(BASE + '/#/compare?a=' + encodeURIComponent(obs[0].id) + '&b=' + encodeURIComponent(obs[1].id), { waitUntil: 'load' });
    await page.waitForSelector('#compareContent .compare-error', { timeout: 15000 });
    const g = await page.evaluate(() => {
      const e = document.querySelector('#compareContent .compare-error').getBoundingClientRect();
      return { text: document.querySelector('#compareContent .compare-error').textContent, right: e.right, sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth };
    });
    assert(g.text.length > 80, 'the error is the long one: ' + g.text);
    assert(g.right <= 375 && g.sw <= 375 && g.bw <= 375, 'sideways ' + JSON.stringify(g));
    assert(errors.length === 0, 'page errors: ' + errors[0]);
    await ctx.close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
