#!/usr/bin/env node
/* Issue #996 — the Nodes page role pills follow the Area and DAGI filters.
 *
 * Against the real Go server. The fixture has no node inside Denmark, so the
 * one kommune=0751 (Aarhus) request is answered in the server's own shape
 * from real fixture nodes of mixed roles, with the server's real whole-table
 * `counts` left in: the pills must count the rows, not those counts.
 *
 *  1. Phone, 375x560 touch, cold start on #/nodes, real taps only: unfiltered
 *     pills equal the server's counts; pick Kommune Aarhus from the sheet's
 *     search and the pills equal the roles of the listed rows; ✕ brings the
 *     server counts back; pick Hjørring (kommune 0860, unmocked, nobody in
 *     it) and the list is empty and every pill reads 0.
 *  2. Desktop warm tab: #/nodes (whole counts) -> #/map -> #/nodes?kommune=0860
 *     must not keep the stale whole counts: empty list, all zero.
 *
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-996-role-pill-counts-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LABELS = { Repeaters: 'repeater', Rooms: 'room', Companions: 'companion', Sensors: 'sensor' };
const ZERO = { repeater: 0, room: 0, companion: 0, sensor: 0 };

let passed = 0, failed = 0, at = '';
async function step(name, fn) {
  at = '';
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ' [' + at + ']: ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #996 role pills follow the Area and DAGI filters against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript(() => {
      try {
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page };
  }
  const listLoaded = (page) => page.waitForFunction(() => {
    const l = document.getElementById('nodesLeft'); return l && l.getAttribute('data-loaded') === 'true';
  });
  // The pills as { role: n }, read from the rendered text.
  const pills = (page) => page.evaluate((labels) => {
    const out = {};
    document.querySelectorAll('#nodeCounts .node-count-pill').forEach((p) => {
      const m = /^(\d+) (\w+)$/.exec(p.textContent.trim());
      if (m && labels[m[2]]) out[labels[m[2]]] = Number(m[1]);
    });
    return out;
  }, LABELS);
  // The listed rows counted by the role badge in each row.
  const rowRoles = (page) => page.evaluate((zero) => {
    const out = Object.assign({}, zero);
    document.querySelectorAll('#nodesBody tr[data-key]').forEach((tr) => {
      const r = tr.children[2].textContent.trim().toLowerCase();
      if (r in out) out[r]++;
    });
    return out;
  }, ZERO);
  const serverCounts = async (page) => {
    const c = (await (await page.request.get(BASE + '/api/nodes?limit=1')).json()).counts;
    return { repeater: c.repeaters || 0, room: c.rooms || 0, companion: c.companions || 0, sensor: c.sensors || 0 };
  };

  async function pick(page, query, text) {
    at = 'pick ' + text;
    await tapWhenSettled(page, '.dagi-trigger');
    await page.waitForSelector('.dagi-panel', { state: 'visible' });
    await tapWhenSettled(page, '.dagi-search');
    await page.keyboard.type(query, { delay: 30 });
    await page.waitForFunction((t) => Array.from(document.querySelectorAll('.dagi-option'))
      .some((o) => o.offsetParent && o.textContent === t), text);
    await page.evaluate((t) => {
      document.querySelectorAll('[data-e2e="pick"]').forEach((o) => o.removeAttribute('data-e2e'));
      Array.from(document.querySelectorAll('.dagi-option')).find((o) => o.offsetParent && o.textContent === t)
        .setAttribute('data-e2e', 'pick');
    }, text);
    await tapWhenSettled(page, '[data-e2e="pick"]');
  }

  await step('375x560, cold start, real taps: Kommune Aarhus pills match the rows; Hjørring (nobody) is all zero', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true);
    const whole = await serverCounts(page);
    let answered = null;
    await ctx.route(/\/api\/nodes\?.*kommune=0751/, async (route) => {
      const real = await route.fetch({ url: route.request().url().replace(/&?kommune=0751/, '') });
      const body = await real.json();
      // Two of each role present (the first page is 500 rows: all of them).
      const per = {};
      const nodes = (body.nodes || []).filter((n) => { per[n.role] = (per[n.role] || 0) + 1; return per[n.role] <= 2; });
      answered = nodes.length;
      await route.fulfill({ json: { nodes, total: nodes.length, counts: body.counts, dagi: { unpositionedHidden: 0 } } });
    });
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.dagi-trigger', { state: 'visible' });
    await listLoaded(page);
    await page.waitForSelector('#nodeCounts .node-count-pill');
    assert(same(await pills(page), whole), 'unfiltered pills ' + JSON.stringify(await pills(page)) + ' vs server ' + JSON.stringify(whole));

    const aarhusAnswer = page.waitForResponse((r) => /\/api\/nodes\?.*kommune=0751/.test(r.url()));
    await pick(page, 'aar', 'Aarhus');
    await aarhusAnswer;
    at = 'aarhus rows';
    await page.waitForFunction(() => /kommune=0751/.test(location.hash));
    await page.waitForFunction((n) => document.querySelectorAll('#nodesBody tr[data-key]').length === n, answered)
      .catch(async (e) => { throw new Error(e.message + ' rows ' + (await page.$$('#nodesBody tr[data-key]')).length + ' answered ' + answered); });
    assert(answered > 1, 'answered only ' + answered + ' node(s)');
    const rows = await rowRoles(page);
    const aarhus = await pills(page);
    assert(same(aarhus, rows), 'Aarhus pills ' + JSON.stringify(aarhus) + ' vs rows ' + JSON.stringify(rows));
    assert(!same(aarhus, whole), 'Aarhus pills still the whole-list counts ' + JSON.stringify(whole));

    at = 'clear';
    await tapWhenSettled(page, '.dagi-clear');
    await page.waitForFunction(() => !/kommune=/.test(location.hash));
    await page.waitForFunction((w) => {
      const t = Array.from(document.querySelectorAll('#nodeCounts .node-count-pill')).map((p) => p.textContent).join('|');
      return t === `${w.repeater} Repeaters|${w.room} Rooms|${w.companion} Companions|${w.sensor} Sensors`;
    }, whole);

    await pick(page, 'hjør', 'Hjørring');
    at = 'hjorring rows';
    await page.waitForFunction(() => /kommune=0860/.test(location.hash));
    await page.waitForFunction(() => document.querySelectorAll('#nodesBody tr[data-key]').length === 0);
    at = 'hjorring pills';
    await page.waitForFunction(() => document.querySelector('.dagi-trigger-label').textContent === 'Kommune: Hjørring');
    await listLoaded(page);
    await page.waitForFunction(() => Array.from(document.querySelectorAll('#nodeCounts .node-count-pill'))
      .every((p) => /^0 /.test(p.textContent.trim())));
    assert(same(await pills(page), ZERO), 'Hjørring pills ' + JSON.stringify(await pills(page)));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= 375), 'sideways scroll');
    await ctx.close();
  });

  await step('1440x900 warm tab: #/nodes, #/map, then link #/nodes?kommune=0860: empty list, every pill 0', async () => {
    const { ctx, page } = await cold({ width: 1440, height: 900 }, false);
    const res = await (await page.request.get(BASE + '/api/nodes?limit=1&kommune=0860')).json();
    assert(!(res.nodes && res.nodes.length) && res.counts.repeaters > 0, 'server shape changed: ' + JSON.stringify(res).slice(0, 200));
    // Loaded unfiltered first, so whole-list pills were on screen once.
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await listLoaded(page);
    assert(same(await pills(page), await serverCounts(page)), 'unfiltered pills');
    await page.evaluate(() => { location.hash = '#/map'; });
    await page.waitForFunction(() => !document.getElementById('nodesLeft'));
    await page.evaluate(() => { location.hash = '#/nodes?kommune=0860'; });
    await page.waitForFunction(() => document.querySelector('.dagi-trigger-label') &&
      document.querySelector('.dagi-trigger-label').textContent === 'Kommune: Hjørring');
    await listLoaded(page);
    await page.waitForSelector('#nodeCounts .node-count-pill');
    assert((await page.$$('#nodesBody tr[data-key]')).length === 0, 'rows listed');
    assert(same(await pills(page), ZERO), 'pills ' + JSON.stringify(await pills(page)));
    await ctx.close();
  });

  await step('no page errors', async () => { assert(errors.length === 0, errors.join(' | ')); });

  await browser.close();
  console.log(`\n  #996 E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
