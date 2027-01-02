/**
 * E2E: the Telemetry view, #/nodes/{pk}/telemetry, in a
 * real browser against a running server with the CI fixture. Playwright
 * answers /api/gateway/telemetry/{pk} (today's answer, the public shape)
 * and /api/gateway/telemetry/{pk}/series (the period answer, worked out as
 * cmd/server/gateway_telemetry_history.go does: the window, six-hour and
 * daily buckets, latest, restarts, firstAt), and adds gatewayTelemetry:
 * true to /api/config/client. Nothing is written anywhere.
 *
 * Asserts:
 *   1. requests: exactly 2 when the view opens (today's and the period's),
 *      then 1 per range, arrow or Now, each asking for the right range and
 *      end; ten ◀ in a row ask ten times, each a period earlier; a range
 *      keeps the period's end, All drops it; a late answer is dropped;
 *   2. the address: a deep link (range, end a year back, topic) asks once
 *      and shows what it asks; the arrows and ranges write it; the view's
 *      ← goes to #/nodes/{pk}?section=node-telemetry and the browser's Back
 *      comes back to the same period;
 *   3. the grid: 12 graphs, 18 lines, legends on the multi-line graphs, the
 *      10 % line inside the Transmit airtime graph, its restart marks, the
 *      bands when averaged (none in Received and sent an hour), the
 *      footnotes (restarts, flood share under Received and sent, the radio
 *      error flags as text), the Scout named and linked, five tiles;
 *   4. layout at 1280, 900 and 375 px: four graphs a row (Power and Load
 *      sharing the first), two a row, then a card a topic; every graph as
 *      wide, the graphs of a row as high (only Received and sent's row taller,
 *      by its five-line legend), plots 140 px high, nothing scrolls
 *      sideways; a resize redraws without a request;
 *   5. the table: built only when its fold opens, 17 columns in the grid's
 *      order, each reading once (and the time);
 *   6. topic= scrolls to its topic, and a tile scrolls there without a
 *      request;
 *   7. a new repeater: the ranges its history cannot fill are greyed out,
 *      and ◀ too; telemetry off: no request and a message; the server's
 *      404: a message and no graphs;
 *   8. 44 px controls, the keyboard (a plot's readout, a range by Enter),
 *      the colours in light and dark (light: the palette validator's four;
 *      dark: the mock-up's four; line 1 never the accent), and
 *      real taps at 375x560 from a cold start: Home, More, Nodes, the
 *      node's row, its page's Telemetry button, then ranges, ◀, the fold,
 *      a tile and ←;
 *   9. timing: All for ten years (18 lines x 3,650 days) drawn in under
 *      500 ms at 1280x800, from the answer's arrival to the second
 *      animation frame after the last graph, best of 3; and in the page at
 *      most 2 vertices a pixel column in every line and band;
 *  10. Customize, Theme > Telemetry graphs, in light and in dark: four rows
 *      (line 1, line 2, flood, direct) for the mode being edited, each
 *      showing the colour drawn; a flood colour picked there recolours the
 *      three flood lines and the legend's key at once, with no request,
 *      leaves direct and line 1 alone, is stored for that mode only and is
 *      drawn again after a reload; no group while telemetry is off; a
 *      panel opened before /api/config/client arrived shows the group once
 *      it arrives;
 *  11. the Telemetry button, from node detail's telemetry field
 *      (Playwright adds telemetry: true to one repeater's answer with
 *      include=advertRoutes; the CI server has telemetry off): at 1280 px
 *      in the side panel, at 900 px in the slide-over and at 375 px on the
 *      full page the phone layout opens, the repeater whose answer says so
 *      has the button after Reach (in the slide-over beside "Open full
 *      detail →", as tall), another repeater has none, and a tap opens the
 *      view (the slide-over closes); the full page shows it from
 *      the field alone (no readings in its own section); opening a node in
 *      the side panel asks nothing of /api/gateway/telemetry, makes one
 *      node-detail and one health request, and asks exactly what opening a
 *      repeater without the button asks;
 *  12. one marker across the graphs and the closer look:
 *      at 1280 px, light and dark, one hover shows the marker
 *      in all 12 graphs at one moment, each of the 18 lines with its
 *      reading at that moment, the dots in their lines' colours; 30 pointer
 *      moves change the graphs once, at the next frame; leaving clears with
 *      no request. The arrow keys step it through every graph (the live
 *      region says it), Escape clears, no history entry. Enter at 365 d
 *      opens the week around the day shown and a click the day around the
 *      reading clicked, one period GET each and a new history entry, the
 *      focus back on the graph; 24 h stays; ◀ adds no entry; Back, Back and
 *      Forward each ask one period GET and nothing else, in the same view
 *      (not mounted again). At 375x560 a real tap looks closer with the
 *      marker where it was tapped, and at 24 h a tap shows the marker in
 *      every graph. A marker update across 12 graphs timed in the page at
 *      365 d and 7 d (200 key steps).
 *  13. Received and sent an hour, its five lines with
 *      the sent ones dashed (the line and its legend key, in the line's
 *      colour), five values at the marker, no min to max when averaged;
 *      a "which graphs" list stored before the two were one graph
 *      (received and sent hidden)
 *      opens the view without it and with the other settings kept.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-node-telemetry-view-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { within } = require('./tests/e2e-within');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';

const {
  DAY, HOUR, RANGES, RANGE_IDS, NAME, SCOUT_NAME, DRAWN, COLUMNS, r3, alignDown,
  periodAnswer, contextMaker,
} = require('./tests/node-telemetry-e2e-mock');
// The mocks (the readings, the answers, the context) are in tests/node-telemetry-e2e-mock.js.
const PAD = { l: 44, r: 14, t: 10, b: 24 };
const PLOT_H = 140;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Telemetry view against ${BASE} ===\n`);

  const res = await fetch(BASE + '/api/nodes?role=repeater&limit=1');
  const fixture = ((await res.json()).nodes || [])[0];
  if (!fixture || !/^[0-9a-f]{64}$/.test(fixture.public_key)) throw new Error('the fixture has no repeater');
  const FIX = fixture.public_key;
  // A second repeater, whose node detail answer has no telemetry field.
  const FIX2 = (((await (await fetch(BASE + '/api/nodes?role=repeater&limit=2')).json()).nodes || [])[1] || {}).public_key;
  if (!/^[0-9a-f]{64}$/.test(FIX2 || '') || FIX2 === FIX) throw new Error('the fixture has no second repeater');
  const OBS = ((await (await fetch(BASE + '/api/observers')).json()).observers || [])[0];
  if (!OBS || !OBS.id) throw new Error('the fixture has no observer');
  const VIEW = BASE + '/#/nodes/' + FIX + '/telemetry';

  const newCtx = contextMaker(browser, FIX, OBS);

  const drawn = (page) => page.evaluate(() => window.__ntv.drawn);
  async function waitDrawn(page, n) {
    await page.waitForFunction((k) => window.__ntv.drawn >= k, n, { timeout: 20000 });
  }
  // After an answer is drawn, a moment for any request that should not come.
  // #2017: kept as a fixed wait on purpose: a state wait would pass before a late request.
  const settle = (page) => page.waitForTimeout(300);
  const series = (rec) => rec.gets.filter((g) => g.includes('/series'));
  const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
  const rangeBtn = (id) => '[data-testid="node-telemetry-range"][data-range="' + id + '"]';
  async function open(page, query) {
    await page.goto(VIEW + (query || ''), { waitUntil: 'domcontentloaded' });
    await waitDrawn(page, 1);
    await page.waitForSelector('[data-testid="node-telemetry-tile"]', { timeout: 10000 });
    await settle(page);
  }
  // A click that asks once: waits for its answer to be drawn.
  async function ask(page, sel) {
    const n = await drawn(page);
    await page.click(sel);
    await waitDrawn(page, n + 1);
    await settle(page);
  }
  async function noSideways(page) {
    const m = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: window.innerWidth }));
    assert(m.doc <= m.vw && m.body <= m.vw, 'scrolls sideways: ' + JSON.stringify(m));
  }
  // The graphs' boxes by topic.
  function boxes(page) {
    return page.evaluate(() => {
      const out = {};
      document.querySelectorAll('[data-testid="node-telemetry-topic"]').forEach((t) => {
        out[t.getAttribute('data-topic')] = Array.from(t.querySelectorAll('[data-testid="node-telemetry-graph"]')).map((g) => {
          const r = g.getBoundingClientRect();
          const p = g.querySelector('svg').getBoundingClientRect();
          return { x: Math.round(r.left), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height), ph: Math.round(p.height), pw: Math.round(p.width) };
        });
      });
      return out;
    });
  }
  const distinct = (xs) => new Set(xs).size;

  // ── 1. Requests, ranges, arrows ──────────────────────────────────────
  {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await step('opening asks exactly twice: today’s answer and the period (7 d up to now)', async () => {
      await open(page);
      assert(rec.gets.length === 2, 'requests: ' + JSON.stringify(rec.gets));
      assert(rec.gets.includes('/api/gateway/telemetry/' + FIX), 'today’s GET: ' + JSON.stringify(rec.gets));
      assert(rec.gets.includes('/api/gateway/telemetry/' + FIX + '/series?range=7d'), 'the period GET: ' + JSON.stringify(rec.gets));
      assert(await page.getAttribute(rangeBtn('7d'), 'aria-pressed') === 'true', '7 d pressed');
      assert(await page.isDisabled('[data-testid="node-telemetry-later"]') && await page.isDisabled('[data-testid="node-telemetry-now"]'), '▶ and Now off at now');
      assert(!(await page.isDisabled('[data-testid="node-telemetry-earlier"]')), '◀ on');
    });
    await step('the name and the Scout as text; the Scout links to its observer page', async () => {
      const title = await page.textContent('.ntv-title');
      assert(title.includes(NAME) && (await page.$$('.ntv-title b')).length === 0, 'the name as text: ' + title);
      const via = page.locator('[data-testid="node-telemetry-via"]');
      assert(await via.textContent() === SCOUT_NAME, 'Scout named');
      assert(await via.getAttribute('href') === '#/observers/' + encodeURIComponent(OBS.id), 'Scout link: ' + await via.getAttribute('href'));
      assert((await page.textContent('[data-testid="node-telemetry-public-intro"]')).includes('through ' + SCOUT_NAME), 'the first line');
    });
    await step('12 graphs, 18 lines, legends on the 3 multi-line graphs (5 + 2 + 2), five tiles', async () => {
      assert(await page.locator('[data-testid="node-telemetry-graph"]').count() === 12, 'graphs');
      assert(await page.locator('[data-testid="node-telemetry-plot"]').count() === 12, 'plots');
      assert(await page.locator('[data-testid="node-telemetry-line"]').count() === 18, 'lines: ' + await page.locator('[data-testid="node-telemetry-line"]').count());
      assert(await page.locator('[data-testid="node-telemetry-band"]').count() === 0, 'no bands for every reading');
      assert(await page.locator('[data-testid="node-telemetry-legend"]').count() === 9, 'legends: ' + await page.locator('[data-testid="node-telemetry-legend"]').count());
      const multi = await page.$$eval('.ntv-multi', (els) => els.map((e) => e.getAttribute('data-graph')));
      assert(multi.join() === 'recvsent,packets,dups', 'multi-line graphs: ' + multi);
      const graphs = await page.$$eval('[data-testid="node-telemetry-graph"]', (els) => els.map((e) => e.getAttribute('data-graph')));
      assert(!graphs.includes('received') && !graphs.includes('sent'), 'Received an hour or Sent an hour still drawn: ' + graphs);
      const tiles = await page.$$eval('[data-testid="node-telemetry-tile"]', (els) => els.map((e) => e.getAttribute('data-tile')));
      assert(tiles.join() === 'battery,temperature,noise,airtime,uptime', 'tiles: ' + tiles);
      const topics = await page.$$eval('[data-testid="node-telemetry-topic"]', (els) => els.map((e) => e.getAttribute('data-topic')));
      assert(topics.join() === 'power,load,radio,traffic,errors', 'topics: ' + topics);
    });
    await step('the 10 % line inside the Transmit airtime graph, a restart mark, the footnotes', async () => {
      const lim = await page.$$eval('[data-graph="airtime"] [data-testid="node-telemetry-limit"]', (els) => els.map((e) => Number(e.getAttribute('y1'))));
      assert(lim.length === 1 && lim[0] > PAD.t && lim[0] < PLOT_H - PAD.b, '10 % line at ' + lim);
      assert(await page.locator('[data-testid="node-telemetry-limit"]').count() === 1, 'only there');
      assert(await page.textContent('[data-graph="airtime"] .ntv-limit-label') === 'Limit 10 %', 'labelled');
      assert(await page.locator('[data-graph="airtime"] [data-testid="node-telemetry-restart-mark"]').count() === 1, 'the restart 30 h ago marked');
      assert(await page.locator('[data-testid="node-telemetry-restart-mark"]').count() === 1, 'only in that graph');
      const feet = await page.$$eval('.ntv-foot', (els) => els.filter((e) => !e.hidden).map((e) => e.textContent));
      assert(/^1 restart in this period \(▾\), the latest /.test(feet[0]), 'restarts: ' + feet[0]);
      assert(/^75 % of what it received in the latest hour came by flood\.$/.test(feet[1]), 'flood share: ' + feet[1]);
      assert(await page.$eval('[data-testid="node-telemetry-foot-flood"]', (f) => f.previousElementSibling.getAttribute('data-graph')) === 'recvsent',
        'the flood share is not under Received and sent an hour');
      assert(/^Radio errors since it started or its stats were cleared: .+ \(as of /.test(feet[2]), 'flags: ' + feet[2]);
      const note = await page.textContent('[data-testid="node-telemetry-period"]');
      assert(/ · every reading · history since /.test(note), 'note: ' + note);
    });
    await step('each range asks once with its own range; the address follows; bands when averaged', async () => {
      for (const id of ['24h', '30d', '90d', '180d', '365d', 'all', '7d']) {
        const before = rec.gets.length;
        await ask(page, rangeBtn(id));
        assert(rec.gets.length === before + 1, id + ': ' + JSON.stringify(rec.gets.slice(before)));
        assert(rec.gets[before] === '/api/gateway/telemetry/' + FIX + '/series?range=' + id, id + ' asked ' + rec.gets[before]);
        const hp = await hashParams(page);
        assert(hp.range === id && !('end' in hp), id + ' address: ' + JSON.stringify(hp));
        assert(await page.getAttribute(rangeBtn(id), 'aria-pressed') === 'true', id + ' pressed');
        // Averaged: a band on every line but Received and sent's five.
        const bands = await page.locator('[data-testid="node-telemetry-band"]').count();
        assert(bands === (RANGES[id][1] ? 13 : 0), id + ' bands: ' + bands);
        assert(await page.locator('[data-graph="recvsent"] [data-testid="node-telemetry-band"]').count() === 0, id + ': a band in Received and sent');
        if (RANGES[id][1]) assert(await page.locator('[data-graph="packets"] [data-testid="node-telemetry-band"]').count() === 2, id + ': Packets lost its bands');
        if (id === 'all') {
          assert(await page.locator('[data-graph="airtime"] [data-testid="node-telemetry-restart-mark"]').count() === 3, 'All: three restarts marked');
          assert(await page.isDisabled('[data-testid="node-telemetry-earlier"]'), 'All: no ◀');
          assert(/a day’s average/.test(await page.textContent('[data-testid="node-telemetry-period"]')), 'All: daily averages');
        }
      }
      assert(errors.length === 0, 'page errors: ' + errors);
    });
    await step('ten ◀ ask ten times, each 7 days earlier; ▶ and Now come back', async () => {
      const before = rec.gets.length;
      const ends = [];
      for (let i = 0; i < 10; i++) {
        await ask(page, '[data-testid="node-telemetry-earlier"]');
        const hp = await hashParams(page);
        ends.push(Number(hp.end));
        assert(rec.gets[rec.gets.length - 1] === '/api/gateway/telemetry/' + FIX + '/series?range=7d&end=' + hp.end, 'asked ' + rec.gets[rec.gets.length - 1]);
      }
      assert(rec.gets.length === before + 10, 'ten GETs: ' + (rec.gets.length - before));
      const t = Math.floor(Date.now() / 1000);
      assert(Math.abs(ends[0] - (t - 7 * DAY)) < 120, 'the first ends 7 days ago: ' + ends[0]);
      assert(ends.every((e, i) => !i || ends[i - 1] - e === 7 * DAY), 'each 7 days earlier: ' + ends);
      assert(/At the end · /.test(await page.textContent('[data-graph="battery"] .ntv-when')), 'an older period says when its last reading came');
      await ask(page, '[data-testid="node-telemetry-later"]');
      assert(Number((await hashParams(page)).end) === ends[8], '▶ one period later');
      await ask(page, '[data-testid="node-telemetry-now"]');
      const hp = await hashParams(page);
      assert(!('end' in hp) && rec.gets[rec.gets.length - 1].endsWith('/series?range=7d'), 'Now: up to now ' + JSON.stringify(hp));
      assert(rec.gets.length === before + 12, 'one GET each');
    });
    await step('a range keeps the period’s end; ◀ in 30 d steps by whole six-hour buckets', async () => {
      await ask(page, '[data-testid="node-telemetry-earlier"]');
      const end = (await hashParams(page)).end;
      await ask(page, rangeBtn('30d'));
      assert(rec.gets[rec.gets.length - 1].endsWith('/series?range=30d&end=' + end), 'kept: ' + rec.gets[rec.gets.length - 1]);
      await ask(page, rangeBtn('all'));
      assert(!('end' in (await hashParams(page))) && rec.gets[rec.gets.length - 1].endsWith('?range=all'), 'All drops it');
      await ask(page, rangeBtn('30d'));
      await ask(page, '[data-testid="node-telemetry-earlier"]');
      const e30 = Number((await hashParams(page)).end);
      assert((e30 + 1) % (6 * HOUR) === 0, '30 d ◀ ends on a six-hour edge: ' + e30);
      await ask(page, '[data-testid="node-telemetry-later"]');
      assert(!('end' in (await hashParams(page))), '▶ after one ◀ is now again');
    });
    await step('a resize redraws the plots at their new width without a request', async () => {
      const before = rec.gets.length;
      await page.setViewportSize({ width: 900, height: 800 });
      await page.waitForTimeout(600); // #2017: kept: a negative check follows (a resize asks for nothing)
      const m = await page.$$eval('[data-testid="node-telemetry-plot"]', (els) => els.map((s) => [Number(s.getAttribute('width')), Math.round(s.parentNode.clientWidth)]));
      assert(m.every(([w, cw]) => Math.abs(w - cw) <= 8), 'widths: ' + JSON.stringify(m));
      assert(rec.gets.length === before, 'no request');
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForFunction(() => { const els = Array.from(document.querySelectorAll('[data-testid="node-telemetry-plot"]')); return els.length > 0 && els.every((s) => Math.abs(Number(s.getAttribute('width')) - Math.round(s.parentNode.clientWidth)) <= 8); }, null, { timeout: 15000 }); // #2017: redrawn at the restored width
    });
    await ctx.close();
  }

  await step('a late answer is dropped: 7 d answering after 24 h does not replace it', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, hold: '7d' });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="node-telemetry-range"]').length === 7);
    await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-tile"]'));
    await page.click(rangeBtn('24h'));
    await waitDrawn(page, 1);
    const note = await page.textContent('[data-testid="node-telemetry-period"]');
    rec.release();
    await page.waitForTimeout(800); // #2017: kept: asserts that the late answer does NOT replace the page
    assert(await page.textContent('[data-testid="node-telemetry-period"]') === note, 'the note changed');
    assert(await drawn(page) === 1, 'drawn again: ' + await drawn(page));
    assert(await page.getAttribute(rangeBtn('24h'), 'aria-pressed') === 'true', '24 h still pressed');
    assert(series(rec).length === 2, 'requests: ' + JSON.stringify(rec.gets));
    await ctx.close();
  });

  // ── 2. The address ───────────────────────────────────────────────────
  await step('a deep link a year back asks once and shows that period; ← and Back', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    const end = Math.floor(Date.now() / 1000) - 365 * DAY;
    await open(page, '?range=365d&end=' + end);
    assert(rec.gets.length === 2, 'requests: ' + JSON.stringify(rec.gets));
    assert(series(rec)[0] === '/api/gateway/telemetry/' + FIX + '/series?range=365d&end=' + end, 'asked ' + series(rec)[0]);
    assert(await page.getAttribute(rangeBtn('365d'), 'aria-pressed') === 'true', '365 d pressed');
    assert(!(await page.isDisabled('[data-testid="node-telemetry-later"]')), '▶ on');
    const note = await page.textContent('[data-testid="node-telemetry-period"]');
    const year = new Date((end - 365 * DAY) * 1000).getFullYear();
    assert(note.includes(String(year)), 'the period a year back: ' + note);
    assert(await page.getAttribute('[data-testid="node-telemetry-back"]', 'href') === '#/nodes/' + FIX + '?section=node-telemetry', '← href');
    await page.click('[data-testid="node-telemetry-back"]');
    await page.waitForSelector('#node-telemetry', { state: 'attached', timeout: 10000 });
    assert(await page.evaluate(() => location.hash) === '#/nodes/' + FIX + '?section=node-telemetry', 'on the node page');
    await page.goBack();
    await waitDrawn(page, 2);
    await settle(page);
    assert(series(rec).slice(-1)[0] === '/api/gateway/telemetry/' + FIX + '/series?range=365d&end=' + end, 'Back: the same period again');
    assert(await page.getAttribute(rangeBtn('365d'), 'aria-pressed') === 'true', 'and range');
    await ctx.close();
  });

  await step('an arrow’s period is in the address, so a reload shows it again', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(page, '?range=90d');
    await ask(page, '[data-testid="node-telemetry-earlier"]');
    const hp = await hashParams(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitDrawn(page, 1);
    await settle(page);
    assert(series(rec).slice(-1)[0] === '/api/gateway/telemetry/' + FIX + '/series?range=90d&end=' + hp.end, 'reloaded: ' + series(rec).slice(-1)[0]);
    await ctx.close();
  });

  // ── 3/4. Layout ──────────────────────────────────────────────────────
  for (const [w, h, perRow] of [[1280, 800, 4], [900, 800, 2], [375, 560, 1]]) {
    await step(w + ' px: ' + (perRow === 1 ? 'a card a topic' : perRow + ' graphs a row') + ', graphs one size, nothing sideways', async () => {
      const { ctx, page } = await newCtx({ viewport: { width: w, height: h } });
      await open(page);
      const b = await boxes(page);
      const all = [].concat(...Object.values(b));
      assert(all.length === 12, 'graphs: ' + all.length);
      assert(all.every((g) => g.ph === PLOT_H), 'plots 140 px high: ' + all.map((g) => g.ph));
      if (perRow === 4) {
        const first = b.power.concat(b.load);
        assert(distinct(first.map((g) => g.y)) === 1 && distinct(first.map((g) => g.x)) === 4, 'Power and Load share the first row');
        assert(distinct(b.radio.map((g) => g.y)) === 1 && distinct(b.radio.map((g) => g.x)) === 4, 'radio: a row of four');
        assert(distinct(b.traffic.map((g) => g.y)) === 1 && distinct(b.traffic.map((g) => g.x)) === 3, 'traffic: a row of three');
        assert(b.traffic[0].x === b.radio[0].x, 'Received and sent at the start of its row');
        assert(b.errors[0].x === b.radio[0].x, 'Receive errors at the start of its row');
      }
      if (perRow === 2) {
        for (const t of ['radio', 'traffic']) assert(distinct(b[t].map((g) => g.y)) === 2 && distinct(b[t].map((g) => g.x)) === 2, t + ': two rows of two');
        assert(b.power[0].y === b.power[1].y, 'Power: one row');
      }
      if (perRow === 1) {
        assert(distinct(all.map((g) => g.x)) === 1 && distinct(all.map((g) => g.y)) === 12, 'one under the other');
      }
      assert(distinct(all.map((g) => g.w)) === 1, 'every graph as wide: ' + all.map((g) => g.w));
      if (perRow > 1) {
        // Every box as high as the others, two-line graphs included; only
        // Received and sent's row is taller, by its legend of five.
        const tallY = b.traffic[0].y;
        const rest = all.filter((g) => g.y !== tallY);
        const tall = all.filter((g) => g.y === tallY);
        assert(distinct(rest.map((g) => g.h)) === 1, 'heights: ' + rest.map((g) => g.h));
        assert(distinct(tall.map((g) => g.h)) === 1 && tall[0].h > rest[0].h && tall[0].h - rest[0].h <= 3 * 24 + 2,
          'Received and sent’s row: ' + tall.map((g) => g.h) + ' against ' + rest[0].h);
        for (const t of Object.keys(b)) {
          const byRow = {};
          b[t].forEach((g) => { (byRow[g.y] = byRow[g.y] || []).push(g.h); });
          Object.values(byRow).forEach((hs) => assert(distinct(hs) === 1, t + ' row heights: ' + hs));
        }
      }
      await noSideways(page);
      await ask(page, rangeBtn('all'));
      await noSideways(page);
      await ctx.close();
    });
  }

  // ── 5. The table ─────────────────────────────────────────────────────
  await step('the table is built when its fold opens: the time and 17 columns in the grid’s order, each reading once', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(page);
    assert(await page.locator('[data-testid="node-telemetry-view-table"]').count() === 0, 'no table while folded');
    assert(await page.locator('[data-testid="node-telemetry-fold"] table, [data-testid="node-telemetry-fold"] td').count() === 0, 'nothing in the fold');
    const before = rec.gets.length;
    await page.click('[data-testid="node-telemetry-fold"] summary');
    await page.waitForSelector('[data-testid="node-telemetry-view-table"]');
    const head = await page.$$eval('[data-testid="node-telemetry-view-table"] thead th', (els) => els.map((e) => e.textContent));
    assert(head.length === 18 && head[0] === 'Time', 'head: ' + head);
    assert(JSON.stringify(head.slice(1)) === JSON.stringify(COLUMNS), 'columns: ' + head.slice(1));
    const rows = await page.locator('[data-testid="node-telemetry-view-table"] tbody tr').count();
    assert(rows >= 167 && rows <= 169, 'a row an hour for 7 days: ' + rows);
    assert(rec.gets.length === before, 'no request');
    await ask(page, rangeBtn('all'));
    const head2 = await page.$$eval('[data-testid="node-telemetry-view-table"] thead th', (els) => els.map((e) => e.textContent));
    assert(head2[0] === 'Day' && head2.length === 18, 'All: by day ' + head2[0]);
    assert(await page.textContent('[data-testid="node-telemetry-fold"] summary') === 'The daily averages as a table', 'its title');
    await noSideways(page);
    await ctx.close();
  });

  // ── 6. Topics ────────────────────────────────────────────────────────
  // A topic scrolled to has its top near the window's top, under the top
  // bar. The last topic may sit lower: the page ends before its top gets
  // there, and then the whole topic is in view above the bottom nav. How
  // much lower depends on the platform's font (at 375 px the last card is
  // 291 px tall on Linux, 310 px on macOS), so the end is told apart and
  // not given a looser bound.
  async function scrolledTo(page, topic, ms) {
    // #2017: wait until the topic is in place, but no longer than the fixed wait this replaced
    // (ms): a scroll that lands later still fails the assertion below (PR#2039 review).
    await within(ms, left => page.waitForFunction((t) => {
      const e = document.querySelector('[data-topic="' + t + '"]');
      if (!e) return false;
      const r = e.getBoundingClientRect(), nav = document.querySelector('.bottom-nav');
      const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : innerHeight;
      const atEnd = scrollY >= document.scrollingElement.scrollHeight - innerHeight - 1;
      return r.top >= 0 && (r.top <= 140 || (atEnd && r.bottom <= navTop));
    }, topic, { timeout: left }));
    const at = await page.$eval('[data-topic="' + topic + '"]', (e) => {
      const r = e.getBoundingClientRect(), nav = document.querySelector('.bottom-nav');
      const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : innerHeight;
      return { top: r.top, bottom: r.bottom, navTop, atEnd: scrollY >= document.scrollingElement.scrollHeight - innerHeight - 1 };
    });
    assert(at.top >= 0 && (at.top <= 140 || (at.atEnd && at.bottom <= at.navTop)), topic + ' ' + JSON.stringify(at));
  }
  for (const [w, h, topic] of [[1280, 800, 'traffic'], [375, 560, 'errors']]) {
    await step(w + ' px: topic=' + topic + ' scrolls to its topic; a tile scrolls without a request', async () => {
      const { ctx, page, rec } = await newCtx({ viewport: { width: w, height: h } });
      await open(page, '?topic=' + topic);
      await scrolledTo(page, topic, 300);
      assert(await page.evaluate(() => scrollY) > 0, 'scrolled');
      await page.evaluate(() => scrollTo(0, 0));
      const before = rec.gets.length;
      await page.click('[data-testid="node-telemetry-tile"][data-tile="uptime"]');
      await page.waitForTimeout(400); // #2017: kept: a negative check follows (a tile asks for nothing)
      await scrolledTo(page, 'load', 400);
      assert((await hashParams(page)).topic === 'load', 'topic in the address');
      assert(await page.evaluate(() => location.hash.startsWith('#/nodes/')), 'still the view');
      assert(rec.gets.length === before, 'no request');
      await ctx.close();
    });
  }

  // ── 7. A new repeater, telemetry off, 404 ────────────────────────────
  await step('a repeater collected for 3 days: 30 d to 365 d and ◀ greyed out', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, history: 3 });
    await open(page);
    const off = {};
    for (const id of RANGE_IDS) off[id] = await page.isDisabled(rangeBtn(id));
    assert(JSON.stringify(off) === JSON.stringify({ '24h': false, '7d': false, '30d': true, '90d': true, '180d': true, '365d': true, all: false }), JSON.stringify(off));
    assert(await page.isDisabled('[data-testid="node-telemetry-earlier"]'), '◀ off before the first reading');
    assert(/history since /.test(await page.textContent('[data-testid="node-telemetry-period"]')), 'says since when');
    // A link to a greyed range shows what it asks.
    await open(page, '?range=90d');
    assert(await page.getAttribute(rangeBtn('90d'), 'aria-pressed') === 'true' && !(await page.isDisabled(rangeBtn('90d'))), 'a linked range shows');
    assert(series(rec).slice(-1)[0].endsWith('?range=90d'), 'and was asked');
    await ctx.close();
  });

  await step('telemetry off on the site: no request, a message', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, off: true });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => { const m = document.querySelector('[data-testid="node-telemetry-view-msg"]'); return m && !m.hidden; });
    await page.waitForTimeout(500); // #2017: kept: a negative check follows (telemetry off: no request)
    assert(await page.textContent('[data-testid="node-telemetry-view-msg"]') === 'Background telemetry is off on this site.', 'message');
    assert(rec.gets.length === 0, 'requests: ' + JSON.stringify(rec.gets));
    // No empty frame, and nothing left that could ask for readings.
    assert(!(await page.isVisible('[data-testid="node-telemetry-topics"]')), 'no graphs');
    for (const id of RANGE_IDS) assert(!(await page.isVisible(rangeBtn(id))), 'no ' + id + ' button');
    assert(!(await page.isVisible('[data-testid="node-telemetry-earlier"]')) && !(await page.isVisible('[data-testid="node-telemetry-now"]')), 'no arrows or Now');
    await ctx.close();
  });

  await step('the server answers 404: a message and no graphs', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, gone: true });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.ntv-empty'));
    await settle(page);
    assert(await page.textContent('[data-testid="node-telemetry-view-msg"]') === 'Background telemetry is off on this site.', 'message');
    assert(!(await page.isVisible('[data-testid="node-telemetry-topics"]')), 'no graphs');
    assert(!(await page.isVisible(rangeBtn('7d'))), 'no range buttons');
    assert(rec.gets.length === 2, 'asked twice: ' + JSON.stringify(rec.gets));
    await ctx.close();
  });

  // ── 8. Controls, keyboard, colours, taps ─────────────────────────────
  // node-remote.css: light the palette validator's four; dark the
  // mock-up's. Line 1 is its own colour, not the accent, in both.
  const COLOURS = {
    light: { c1: 'rgb(37, 125, 224)', c2: 'rgb(194, 65, 12)', flood: 'rgb(0, 143, 122)', direct: 'rgb(161, 98, 7)' },
    dark: { c1: 'rgb(74, 158, 255)', c2: 'rgb(231, 102, 36)', flood: 'rgb(0, 168, 136)', direct: 'rgb(210, 142, 5)' },
  };
  for (const theme of ['light', 'dark']) {
    await step(theme + ': the four line colours; 44 px controls; the keyboard', async () => {
      const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
      await open(page);
      const c = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--accent)';
        document.body.appendChild(probe);
        const accent = getComputedStyle(probe).color;
        probe.remove();
        const stroke = (sel) => getComputedStyle(document.querySelector(sel)).stroke;
        return { accent, theme: document.documentElement.getAttribute('data-theme'),
          c1: stroke('[data-graph="battery"] .ntv-line'), c2: stroke('[data-graph="packets"] .ntv-s-c2 .ntv-line'),
          flood: stroke('[data-graph="recvsent"] .ntv-s-flood .ntv-line'), direct: stroke('[data-graph="recvsent"] .ntv-s-direct .ntv-line'),
          key: getComputedStyle(document.querySelector('[data-graph="recvsent"] .ntv-key.ntv-s-flood')).borderTopColor,
          // The sent lines: dashed, in their route's colour, the key too.
          sentFlood: stroke('[data-graph="recvsent"] .ntv-s-flood .ntv-line.ntv-dashed'),
          sentKey: getComputedStyle(document.querySelector('[data-graph="recvsent"] .ntv-key.ntv-s-flood.ntv-key-dashed')).borderTopColor };
      });
      assert(c.c1 === COLOURS[theme].c1, theme + ' line 1 ' + c.c1 + ', not ' + COLOURS[theme].c1 + ' (the accent is ' + c.accent + ')');
      for (const k of ['c2', 'flood', 'direct']) assert(c[k] === COLOURS[theme][k], theme + ' ' + k + ': ' + c[k]);
      assert(c.key === COLOURS[theme].flood, 'the legend’s key in its line’s colour: ' + c.key);
      assert(c.sentFlood === COLOURS[theme].flood && c.sentKey === COLOURS[theme].flood, 'the dashed sent flood line and key in flood: ' + c.sentFlood + ' ' + c.sentKey);
      const small = await page.$$eval('.ntv-seg button, .ntv-back, .nt-tile, [data-testid="node-telemetry-fold"] summary', (els) => els
        .map((e) => { const r = e.getBoundingClientRect(); return [e.textContent.slice(0, 12), Math.round(r.width), Math.round(r.height)]; })
        .filter(([, w, h]) => w < 44 || h < 44));
      assert(small.length === 0, 'under 44 px: ' + JSON.stringify(small));
      // A plot's readout from the keyboard.
      const sel = '[data-graph="airtime"] [data-testid="node-telemetry-plot"]';
      const rest = await page.textContent('[data-graph="airtime"] .ntv-when');
      await page.focus(sel);
      const latest = await page.textContent('[data-graph="airtime"] .ntv-when');
      await page.keyboard.press('ArrowLeft');
      const prev = await page.textContent('[data-graph="airtime"] .ntv-when');
      await page.keyboard.press('Home');
      const first = await page.textContent('[data-graph="airtime"] .ntv-when');
      assert(/^Latest · /.test(rest) && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(latest) && prev < latest && first < prev, 'readout: ' + [rest, latest, prev, first]);
      assert(await page.locator('[data-graph="airtime"] .nt-cross[visibility="visible"]').count() === 1, 'the hairline shows');
      // One marker for all: Tab to the next graph shows its latest in
      // every graph; Escape shows the values at rest again.
      await page.keyboard.press('Tab');
      await within(100, left => page.waitForFunction(() => { const a = document.activeElement && document.activeElement.closest('[data-graph]'); return !!a && a.getAttribute('data-graph') === 'queue'; }, null, { timeout: left })); // #2017: within the old 100 ms; the assertion below reports it
      assert(await page.evaluate(() => document.activeElement.closest('[data-graph]').getAttribute('data-graph')) === 'queue', 'Tab: the next graph');
      assert(await page.textContent('[data-graph="airtime"] .ntv-when') === latest, 'its focus moves the marker to the latest');
      await page.keyboard.press('Escape');
      assert(await page.textContent('[data-graph="airtime"] .ntv-when') === rest, 'Escape shows the latest again');
      // A range by Enter.
      const before = rec.gets.length;
      const n = await drawn(page);
      await page.focus(rangeBtn('24h'));
      await page.keyboard.press('Enter');
      await waitDrawn(page, n + 1);
      await settle(page);
      assert(rec.gets.length === before + 1 && rec.gets[before].endsWith('?range=24h'), 'Enter asked ' + rec.gets.slice(before));
      await ctx.close();
    });
  }

  await step('375x560 from a cold start: Home, More, Nodes, the node’s row, its Telemetry button, the view; real taps', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 } });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
    await tapWhenSettled(page, '[data-bottom-nav-more-route="nodes"]');
    await page.waitForFunction(() => location.hash.indexOf('#/nodes') === 0, null, { timeout: 10000 });
    // The key column is hidden at phone width: the row's first visible cell.
    await page.waitForSelector('tr[data-key="' + FIX + '"]', { timeout: 30000 });
    await page.locator('tr[data-key="' + FIX + '"] td:visible').first().tap({ timeout: 10000 });
    await page.waitForSelector('.node-full-actions [data-testid="node-telemetry-btn"]', { timeout: 15000 });
    assert(await page.evaluate(() => location.hash) === '#/nodes/' + FIX, 'the row opened the node page');
    // The node page's own Telemetry section asks for today's answer too, and draws its tiles.
    await page.waitForFunction(() => document.querySelector('#node-telemetry [data-testid="node-telemetry-tile"]'), null, { timeout: 15000 });
    // The field and the drawn readings (onShown) both ask for it: one button.
    assert(await page.$$eval('[data-testid="node-telemetry-btn"]', (b) => b.length) === 1, 'not one Telemetry button');
    const start = rec.gets.length;
    await tapWhenSettled(page, '.node-full-actions [data-testid="node-telemetry-btn"]');
    await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '/telemetry', FIX, { timeout: 10000 });
    await waitDrawn(page, 1);
    await page.waitForSelector('[data-testid="node-telemetry-tile"]');
    await settle(page);
    const opened = rec.gets.length - start;
    let n = await drawn(page);
    let before = rec.gets.length;
    await tapWhenSettled(page, rangeBtn('30d'));
    await waitDrawn(page, ++n);
    await settle(page);
    assert(rec.gets.length === before + 1 && rec.gets[before].endsWith('?range=30d'), 'tap 30 d asked ' + rec.gets.slice(before));
    before = rec.gets.length;
    await tapWhenSettled(page, '[data-testid="node-telemetry-earlier"]');
    await waitDrawn(page, ++n);
    await settle(page);
    assert(rec.gets.length === before + 1 && /\?range=30d&end=\d+$/.test(rec.gets[before]), 'tap ◀ asked ' + rec.gets.slice(before));
    await tapWhenSettled(page, '[data-testid="node-telemetry-fold"] summary');
    await page.waitForSelector('[data-testid="node-telemetry-view-table"]');
    assert(await page.locator('[data-testid="node-telemetry-view-table"] thead th').count() === 18, 'the table');
    await noSideways(page);
    before = rec.gets.length;
    await tapWhenSettled(page, '[data-testid="node-telemetry-tile"][data-tile="noise"]');
    await page.waitForTimeout(500); // #2017: kept: a negative check follows (a tile asks for nothing)
    const top = await page.$eval('[data-topic="radio"]', (e) => e.getBoundingClientRect().top);
    assert(top >= 0 && top <= 140 && (await hashParams(page)).topic === 'radio' && rec.gets.length === before, 'tile: radio at ' + top);
    await tapWhenSettled(page, '[data-testid="node-telemetry-back"]');
    await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '?section=node-telemetry', FIX);
    assert(opened === 2, 'opening asked twice: ' + opened);
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  // ── 9. Timing ────────────────────────────────────────────────────────
  await step('All for ten years (18 x 3,650 days) drawn in under 500 ms at 1280x800, best of 3; ≤ 2 vertices a column', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(page);
    const runs = [];
    for (let i = 0; i < 3; i++) {
      await ask(page, rangeBtn('all'));
      runs.push(await page.evaluate(() => window.__ntv.runs[window.__ntv.runs.length - 1]));
      if (i < 2) await ask(page, rangeBtn('7d'));
    }
    // For the record: answer to last graph drawn, without the frames.
    const js = await page.evaluate(() => {
      const a = performance.getEntriesByName('node-telemetry-answer');
      const d = performance.getEntriesByName('node-telemetry-drawn');
      return d[d.length - 1].startTime - a[a.length - 1].startTime;
    });
    console.log('    the last run: ' + js.toFixed(1) + ' ms from the answer’s arrival to its last graph drawn (body read and parsed included)');
    const answer = periodAnswer(rec.o, 'all', null);
    const days = answer.series.find((s) => s.name === 'voltage').buckets.length;
    const best = Math.min(...runs);
    console.log('    runs (ms): ' + runs.map((r) => r.toFixed(1)).join(', ') + '; best ' + best.toFixed(1) + ' ms; ' + days + ' daily buckets a line');
    assert(days === 3650, 'ten years of days: ' + days);
    assert(best < 500, 'best ' + best.toFixed(1) + ' ms');
    const v = await page.$$eval('[data-testid="node-telemetry-plot"]', (svgs) => svgs.map((s) => {
      const cols = Number(s.getAttribute('data-cols'));
      const count = (d) => (d.match(/[ML]/g) || []).length;
      return { cols, lines: Array.from(s.querySelectorAll('.ntv-line')).map((p) => count(p.getAttribute('d'))),
        bands: Array.from(s.querySelectorAll('.ntv-band')).map((p) => count(p.getAttribute('d'))) };
    }));
    const lines = v.reduce((a, s) => a + s.lines.length, 0);
    const bands = v.reduce((a, s) => a + s.bands.length, 0);
    // Every line but Received and sent's five has its band.
    assert(lines === 18 && bands === 13, 'lines and bands: ' + lines + ', ' + bands);
    const over = v.filter((s) => s.lines.concat(s.bands).some((n) => n > 2 * s.cols));
    assert(over.length === 0, 'over 2 a column: ' + JSON.stringify(over));
    const most = Math.max(...v.map((s) => Math.max(...s.lines, ...s.bands) / s.cols));
    console.log('    vertices: at most ' + most.toFixed(2) + ' a column (' + v.map((s) => s.cols).join(', ') + ' columns)');
    await ctx.close();
  });

  // ── 10. The colours in Customize (Theme > Telemetry graphs) ──────────
  // The palette button, then the Theme tab (as test-882-m2-scope-customizer-e2e.js).
  async function openThemeTab(page) {
    if (!(await page.$('.cust-overlay:not(.hidden)'))) {
      await page.click('#customizeToggle');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
    }
    await page.click('.cust-tab[data-tab="theme"]');
    await page.waitForSelector('.cust-panel[data-panel="theme"].active', { timeout: 4000 });
  }
  const KEYS = ['telemetryLine1', 'telemetryLine2', 'telemetryFlood', 'telemetryDirect'];
  const hexOf = (rgb) => '#' + rgb.match(/\d+/g).slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('');
  const PICK = '#d61f69';
  const PICK_RGB = 'rgb(214, 31, 105)';
  const strokes = (page, cls) => page.$$eval('[data-testid="node-telemetry-plot"] .' + cls + ' .ntv-line', (ps) => ps.map((p) => getComputedStyle(p).stroke));
  for (const theme of ['light', 'dark']) {
    await step(theme + ': Theme > Telemetry graphs shows the four colours and recolours the flood lines at once, with no request; a reload keeps it; the other mode draws its own; the reset dot takes it off', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
      await open(page);
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
      await openThemeTab(page);
      const sec = theme === 'dark' ? 'themeDark' : 'theme';
      const group = page.locator('.cust-panel[data-panel="theme"] .cust-telemetry-colors');
      assert(await group.count() === 1, 'no Telemetry graphs group');
      assert(await group.locator('summary').textContent() === 'Telemetry graphs (4 options)', 'summary');
      await group.locator('summary').click();
      const rows = await group.locator('.cust-color-row').evaluateAll((rs) => rs.map((r) => ({
        label: r.querySelector('label').textContent, hint: r.querySelector('.cust-hint').textContent,
        field: r.querySelector('input').getAttribute('data-cv2-field'), value: r.querySelector('input').value,
        hex: r.querySelector('.cust-hex').textContent, h: Math.round(r.getBoundingClientRect().height) })));
      assert(JSON.stringify(rows.map((r) => r.field)) === JSON.stringify(KEYS.map((k) => sec + '.' + k)), 'fields: ' + JSON.stringify(rows));
      assert(JSON.stringify(rows.map((r) => r.label)) === JSON.stringify(['Telemetry line 1', 'Telemetry line 2', 'Flood', 'Direct']), 'labels');
      assert(rows.every((r) => /^Telemetry view: /.test(r.hint) && r.h > 0), 'hints shown');
      // Unpicked, each row shows what the view draws with.
      const drawnNow = await page.evaluate(() => {
        const s = (sel) => getComputedStyle(document.querySelector(sel)).stroke;
        return [s('[data-graph="battery"] .ntv-line'), s('[data-graph="packets"] .ntv-s-c2 .ntv-line'),
          s('[data-graph="recvsent"] .ntv-s-flood .ntv-line'), s('[data-graph="recvsent"] .ntv-s-direct .ntv-line')];
      });
      assert(JSON.stringify(rows.map((r) => r.value)) === JSON.stringify(drawnNow.map(hexOf)), 'swatches ' + rows.map((r) => r.value) + ' vs drawn ' + drawnNow.map(hexOf));
      const before = rec.gets.length;
      const direct0 = await strokes(page, 'ntv-s-direct');
      const line1 = await strokes(page, 'ntv-s-c1');
      const field = '[data-cv2-field="' + sec + '.telemetryFlood"]';
      // A native picker cannot be driven: the value is filled (its input
      // event recolours at once), then the change it fires on closing.
      await page.fill(field, PICK);
      const live = await strokes(page, 'ntv-s-flood');
      assert(live.length === 3 && live.every((s) => s === PICK_RGB), 'flood lines while picking: ' + live);
      await page.dispatchEvent(field, 'change');
      await page.waitForTimeout(700); // the debounced write (#2017: kept: no observable state tells that it has run)
      const flood = await strokes(page, 'ntv-s-flood');
      assert(flood.length === 3 && flood.every((s) => s === PICK_RGB), 'flood lines: ' + flood);
      const key = await page.$eval('[data-graph="recvsent"] .ntv-key.ntv-s-flood', (e) => getComputedStyle(e).borderTopColor);
      assert(key === PICK_RGB, 'the legend’s flood key: ' + key);
      assert(JSON.stringify(await strokes(page, 'ntv-s-direct')) === JSON.stringify(direct0), 'direct lines changed');
      assert(JSON.stringify(await strokes(page, 'ntv-s-c1')) === JSON.stringify(line1), 'line 1 changed');
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}'));
      assert(stored[sec] && stored[sec].telemetryFlood === PICK, 'stored: ' + JSON.stringify(stored));
      const other = theme === 'dark' ? 'theme' : 'themeDark';
      assert(!(stored[other] && stored[other].telemetryFlood), 'stored in the other mode too: ' + JSON.stringify(stored));
      assert(rec.gets.length === before, 'recolouring asked: ' + rec.gets.slice(before));
      // A reload draws with the pick again.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitDrawn(page, 1);
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
      const again = await strokes(page, 'ntv-s-flood');
      assert(again.length === 3 && again.every((s) => s === PICK_RGB), 'after a reload: ' + again);
      // Per mode: the other mode draws its own flood colour, not this pick,
      // and coming back draws the pick again, all without a reload.
      const otherTheme = theme === 'dark' ? 'light' : 'dark';
      const floodIs = (rgb) => page.waitForFunction((want) => {
        const ps = document.querySelectorAll('[data-testid="node-telemetry-plot"] .ntv-s-flood .ntv-line');
        return ps.length === 3 && Array.from(ps).every((p) => getComputedStyle(p).stroke === want);
      }, rgb, { timeout: 4000 }).then(() => true, () => false);
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), otherTheme);
      assert(await floodIs(COLOURS[otherTheme].flood), otherTheme + ' draws the ' + theme + ' pick: ' + (await strokes(page, 'ntv-s-flood')));
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      assert(await floodIs(PICK_RGB), 'back in ' + theme + ': ' + (await strokes(page, 'ntv-s-flood')));
      // The row's reset dot takes the pick off at once.
      await openThemeTab(page);
      const g2 = page.locator('.cust-panel[data-panel="theme"] .cust-telemetry-colors');
      if (!(await g2.evaluate((d) => d.open))) await g2.locator('summary').click();
      await g2.locator('.cust-color-row').nth(2).locator('.cv2-override-dot').click();
      assert(await floodIs(COLOURS[theme].flood), 'after the reset dot: ' + (await strokes(page, 'ntv-s-flood')));
      const after = await page.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}'));
      assert(!(after[sec] && after[sec].telemetryFlood), 'still stored: ' + JSON.stringify(after));
      assert(errors.length === 0, 'page errors: ' + errors);
      await ctx.close();
    });
  }

  await step('telemetry off: the Theme tab has no Telemetry graphs group', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, off: true });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
    await openThemeTab(page);
    assert(await page.locator('.cust-telemetry-colors').count() === 0, 'a Telemetry graphs group');
    assert(await page.locator('[data-cv2-field*=".telemetry"]').count() === 0, 'a telemetry colour field');
    assert(await page.locator('.cust-panel[data-panel="theme"] .cust-scope-colors').count() === 1, 'the other groups');
    await ctx.close();
  });

  await step('a panel opened before the client config arrived shows the group once it arrives', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, holdConfig: true });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await openThemeTab(page);
    await page.waitForTimeout(300); // #2017: kept: asserts the group is NOT shown yet
    assert(await page.locator('.cust-telemetry-colors').count() === 0, 'shown before the config said so');
    rec.releaseConfig();
    await page.waitForSelector('.cust-panel[data-panel="theme"].active .cust-telemetry-colors', { timeout: 10000 });
    assert(await page.locator('.cust-overlay:not(.hidden)').count() === 1, 'the panel closed');
    await ctx.close();
  });

  // ── 11. The Telemetry button ──────────────────────────────────
  const BTN = '[data-testid="node-telemetry-btn"]';
  // The node's own requests (its key in the URL), the key replaced so two
  // runs compare, sorted; and every request to the telemetry API.
  const nodeRequests = (rec, from, pk) => rec.requests.slice(from)
    .filter((u) => u.toLowerCase().includes(pk))
    .map((u) => { const x = new URL(u); return (x.pathname + x.search).split(pk).join('{pk}'); }).sort();
  const telemetryRequests = (rec, from) => rec.requests.slice(from).filter((u) => new URL(u).pathname.startsWith('/api/gateway/telemetry'));
  // The button right after its row's Reach chip.
  const afterReach = (page, rowSel) => page.$eval(rowSel, (row) => {
    const b = row.querySelector('[data-testid="node-telemetry-btn"]');
    const prev = b && b.previousElementSibling;
    return !!prev && /\/reach$/.test(prev.getAttribute('href') || '');
  });
  // Until no request has come for half a second (the panel's neighbours,
  // paths and clock come after its detail).
  async function quiet(page, rec) {
    let n = -1;
    for (let i = 0; i < 60 && n !== rec.requests.length; i++) { n = rec.requests.length; await page.waitForTimeout(500); }
  }
  // Opens pk in the side panel (1280 px) by a click on its row; returns
  // where its requests start in rec.requests.
  async function openInPanel(page, rec, pk) {
    await quiet(page, rec);
    const from = rec.requests.length;
    await page.locator('tr[data-key="' + pk + '"] td:visible').first().click();
    await page.waitForFunction((k) => {
      const e = document.querySelector('#nodesRight .node-detail-key');
      return e && e.textContent.trim() === k;
    }, pk, { timeout: 15000 });
    await quiet(page, rec);
    return from;
  }
  async function nodesList(page, pk) {
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('tr[data-key="' + pk + '"]', { timeout: 30000 });
  }

  await step('1280 px side panel: the button after Reach where the answer says telemetry, none for another; opening a node asks nothing more of its own; a click opens the view', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await nodesList(page, FIX);
    const f1 = await openInPanel(page, rec, FIX);
    assert(await page.isVisible('#nodesRight .node-detail-role ' + BTN), 'no button for the repeater whose answer says telemetry');
    assert(await afterReach(page, '#nodesRight .node-detail-role'), 'not right after Reach');
    assert(await page.getAttribute('#nodesRight ' + BTN, 'href') === '#/nodes/' + FIX + '/telemetry', 'its link');
    assert(/\bnode-action-chip\b/.test(await page.getAttribute('#nodesRight ' + BTN, 'class')), 'a chip like its neighbours');
    const mine = nodeRequests(rec, f1, FIX);
    assert(telemetryRequests(rec, f1).length === 0, 'asked the telemetry API: ' + telemetryRequests(rec, f1));
    assert(mine.filter((u) => u === '/api/nodes/{pk}?include=advertRoutes').length === 1 && mine.filter((u) => u === '/api/nodes/{pk}/health').length === 1,
      'node detail and health once each: ' + JSON.stringify(mine));
    const f2 = await openInPanel(page, rec, FIX2);
    assert(!(await page.$('#nodesRight ' + BTN)), 'a button for a repeater whose answer does not say telemetry');
    assert(telemetryRequests(rec, f2).length === 0, 'asked the telemetry API for the other: ' + telemetryRequests(rec, f2));
    // The same node where its answer has no field asks exactly the same.
    const plain = await newCtx({ viewport: { width: 1280, height: 800 }, button: [] });
    try {
      await nodesList(plain.page, FIX);
      const f0 = await openInPanel(plain.page, plain.rec, FIX);
      assert(!(await plain.page.$('#nodesRight ' + BTN)), 'a button without the field');
      const before = nodeRequests(plain.rec, f0, FIX);
      assert(JSON.stringify(mine) === JSON.stringify(before), 'the button asked more: ' + JSON.stringify(mine) + ' against ' + JSON.stringify(before));
      assert(telemetryRequests(plain.rec, 0).length === 0, 'the panel asked the telemetry API');
    } finally { await plain.ctx.close(); }
    await openInPanel(page, rec, FIX);
    await page.click('#nodesRight ' + BTN);
    await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '/telemetry', FIX, { timeout: 10000 });
    await waitDrawn(page, 1);
    assert(await page.isVisible('[data-testid="node-telemetry-tile"]'), 'the view');
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  await step('900 px slide-over: the button where the answer says telemetry, none for another; no telemetry request; a click opens the view and closes the panel', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 900, height: 800 } });
    await nodesList(page, FIX);
    const inSlide = async (pk) => {
      await quiet(page, rec);
      const from = rec.requests.length;
      await page.locator('tr[data-key="' + pk + '"] td:visible').first().click();
      await page.waitForFunction((k) => {
        const c = document.querySelector('.slide-over-content');
        return window.SlideOver && window.SlideOver.isOpen() && c && c.textContent.indexOf(k) !== -1 && c.querySelector('a.btn-primary');
      }, pk, { timeout: 15000 });
      await quiet(page, rec);
      return from;
    };
    const f1 = await inSlide(FIX);
    assert(await page.isVisible('.slide-over-content ' + BTN), 'no button in the slide-over');
    assert(await page.getAttribute('.slide-over-content ' + BTN, 'href') === '#/nodes/' + FIX + '/telemetry', 'its link');
    // Beside "Open full detail →", the same height (a button like it, not a chip).
    const [fullH, btnH] = await page.$eval('.slide-over-content ' + BTN, (b) => [b.previousElementSibling.getBoundingClientRect().height, b.getBoundingClientRect().height]);
    assert(Math.abs(fullH - btnH) <= 1, 'heights ' + fullH + ' / ' + btnH);
    assert(telemetryRequests(rec, f1).length === 0, 'asked the telemetry API: ' + telemetryRequests(rec, f1));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !window.SlideOver.isOpen());
    await inSlide(FIX2);
    assert(!(await page.$('.slide-over-content ' + BTN)), 'a button for a repeater whose answer does not say telemetry');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !window.SlideOver.isOpen());
    await inSlide(FIX);
    await page.click('.slide-over-content ' + BTN);
    await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '/telemetry', FIX, { timeout: 10000 });
    await waitDrawn(page, 1);
    assert(await page.evaluate(() => !window.SlideOver.isOpen() && !document.querySelector('.slide-over-panel[data-state="open"]')), 'the slide-over stays open over the view');
    assert(await page.isVisible('[data-testid="node-telemetry-tile"]'), 'the view');
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  await step('375 px, the full page a row opens: the button from the field alone, after Reach, 44 px; none for another repeater; a tap opens the view', async () => {
    // Today's answer has no readings of the last 7 days (an opted-out
    // repeater with older ones), so the page's section draws none: the
    // button comes from node detail's field alone.
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, todayEmpty: true });
    await nodesList(page, FIX);
    await page.locator('tr[data-key="' + FIX + '"] td:visible').first().tap({ timeout: 10000 });
    await page.waitForSelector('.node-full-actions ' + BTN, { timeout: 15000 });
    assert(await page.evaluate(() => location.hash) === '#/nodes/' + FIX, 'a row opens the full page at 375 px');
    assert(await afterReach(page, '.node-full-actions'), 'not right after Reach');
    for (let i = 0; i < 50 && !rec.gets.includes('/api/gateway/telemetry/' + FIX); i++) await page.waitForTimeout(100);
    await settle(page);
    assert(await page.$eval('#node-telemetry', (e) => e.hidden), 'the section drew readings, so the field is not what showed the button');
    assert(await page.$$eval(BTN, (b) => b.length) === 1, 'one button');
    // Another repeater: no field, no readings, no button.
    await page.goto(BASE + '/#/nodes/' + FIX2, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((k) => { const e = document.querySelector('.node-full-card .node-detail-key'); return e && e.textContent.trim() === k; }, FIX2, { timeout: 15000 });
    for (let i = 0; i < 50 && !rec.gets.includes('/api/gateway/telemetry/' + FIX2); i++) await page.waitForTimeout(100);
    await settle(page);
    assert(!(await page.$(BTN)), 'a button for a repeater whose answer does not say telemetry');
    await page.goto(BASE + '/#/nodes/' + FIX, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.node-full-actions ' + BTN, { timeout: 15000 });
    await tapWhenSettled(page, '.node-full-actions ' + BTN);
    await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '/telemetry', FIX, { timeout: 10000 });
    await waitDrawn(page, 1);
    await noSideways(page);
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  // ── 12. One marker across the graphs, and the closer look ──
  // Every graph's marker: the hairline, its dots, its values and time line.
  const markers = (page) => page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="node-telemetry-graph"]')).map((g) => {
    const hair = g.querySelector('[data-testid="node-telemetry-marker"]');
    return {
      id: g.getAttribute('data-graph'), hair: hair && hair.getAttribute('visibility'), x: hair && Number(hair.getAttribute('x1')),
      when: g.querySelector('.ntv-when').textContent,
      vals: Array.from(g.querySelectorAll('.ntv-val strong')).map((e) => e.textContent),
      dots: Array.from(g.querySelectorAll('[data-testid="node-telemetry-marker-dot"]')).map((d) => d.getAttribute('visibility')),
    };
  }));
  const plotBox = (page, graph) => page.$eval('[data-graph="' + graph + '"] [data-testid="node-telemetry-plot"]', (s) => {
    const r = s.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  });
  // The x in the page of a fraction f across a plot's drawing area (its
  // axis padding left out).
  const atFrac = (b, f) => b.x + (PAD.l + f * (b.width / b.height * PLOT_H - PAD.l - PAD.r)) * (b.height / PLOT_H);
  const whenSecs = (page, w) => page.evaluate((s) => new Date(s.replace(' ', 'T')).getTime() / 1000, w);
  const focusedGraphId = (page) => page.evaluate(() => {
    const g = document.activeElement && document.activeElement.closest('[data-graph]');
    return g ? g.getAttribute('data-graph') : null;
  });
  // Requests the page made to the period GET and today's GET (page.on('request')).
  const reqs = (rec) => ({
    series: rec.requests.filter((u) => u.includes('/api/gateway/telemetry/' + FIX + '/series')).length,
    today: rec.requests.filter((u) => new URL(u).pathname === '/api/gateway/telemetry/' + FIX).length,
  });
  for (const theme of ['light', 'dark']) {
    await step('1280 px ' + theme + ': one hover shows the marker in all 12 graphs at one moment, each of the 18 lines with its value; one update a frame; leaving clears', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
      await open(page);
      const rest = await markers(page);
      assert(rest.every((g) => g.hair === 'hidden') && rest.every((g) => /^Latest · /.test(g.when)), 'at rest: ' + JSON.stringify(rest.map((g) => g.when)));
      const before = rec.gets.length;
      const b = await plotBox(page, 'airtime');
      await page.mouse.move(atFrac(b, 0.5), b.y + b.height / 2);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="node-telemetry-marker"][visibility="visible"]').length === 12, null, { timeout: 5000 });
      const m = await markers(page);
      assert(m.length === 12 && m.every((g) => g.hair === 'visible'), 'a hairline in every graph: ' + m.map((g) => g.hair));
      assert(distinct(m.map((g) => g.when)) === 1 && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(m[0].when), 'one moment in all: ' + distinct(m.map((g) => g.when)) + ' ' + m[0].when);
      const vals = [].concat(...m.map((g) => g.vals));
      const dots = [].concat(...m.map((g) => g.dots));
      assert(vals.length === 18 && dots.length === 18 && dots.every((d) => d === 'visible'), 'a dot on every line: ' + dots);
      // Received and sent an hour: five values at the marker, no min to max.
      const rs = m.find((g) => g.id === 'recvsent');
      assert(rs.vals.length === 5 && rs.vals.every((x) => x !== '—') && rs.dots.every((d) => d === 'visible'), 'Received and sent at the marker: ' + JSON.stringify(rs));
      // Each value is that line's reading at the moment, in the order drawn.
      const t = await whenSecs(page, m[0].when);
      const want = await page.evaluate((xs) => xs.map((x) => window.NodeTelemetry.fmt(x)), DRAWN.map(([, , f]) => r3(f(t))));
      const got = vals.map((x) => (x.match(/^-?[\d.]+/) || [''])[0]);
      assert(JSON.stringify(got) === JSON.stringify(want), 'values at ' + m[0].when + ': ' + JSON.stringify(got) + ', want ' + JSON.stringify(want));
      const tBox = await plotBox(page, 'battery');
      assert(Math.abs(t - (Math.floor(Date.now() / 1000) - 3.5 * DAY)) < 2 * HOUR, 'the middle of the week: ' + m[0].when + ' (' + tBox.width + ' px)');
      // Colours: the dots in their line's colour, the hairline muted.
      const c = await page.evaluate(() => {
        const g = document.querySelector('[data-graph="recvsent"]');
        const probe = document.createElement('span');
        probe.style.color = 'var(--text-muted)';
        document.body.appendChild(probe);
        const muted = getComputedStyle(probe).color;
        probe.remove();
        return { muted, hair: getComputedStyle(g.querySelector('[data-testid="node-telemetry-marker"]')).stroke,
          flood: getComputedStyle(g.querySelector('.ntv-s-flood [data-testid="node-telemetry-marker-dot"]')).fill,
          direct: getComputedStyle(g.querySelector('.ntv-s-direct [data-testid="node-telemetry-marker-dot"]')).fill };
      });
      assert(c.flood === COLOURS[theme].flood && c.direct === COLOURS[theme].direct && c.hair === c.muted, theme + ' colours: ' + JSON.stringify(c));
      // 30 moves in one go: the graphs change once, at the next frame.
      const mut = await page.evaluate(() => new Promise((resolve) => {
        const hairs = Array.from(document.querySelectorAll('[data-testid="node-telemetry-marker"]'));
        let records = 0;
        const mo = new MutationObserver((rs) => { records += rs.length; });
        hairs.forEach((h) => mo.observe(h, { attributes: true, attributeFilter: ['x1'] }));
        // On the graph the pointer is over (Transmit airtime).
        const s = document.querySelector('[data-graph="airtime"] [data-testid="node-telemetry-plot"]');
        const r = s.getBoundingClientRect();
        for (let k = 0; k < 30; k++) {
          s.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * (0.2 + k * 0.02), clientY: r.top + r.height / 2, bubbles: true }));
        }
        const sync = records + mo.takeRecords().length;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          records += mo.takeRecords().length;
          mo.disconnect();
          resolve({ sync: sync, records: records, x: hairs.map((h) => h.getAttribute('x1')) });
        }));
      }));
      assert(mut.sync === 0, 'nothing written before the frame: ' + mut.sync);
      assert(mut.records === 12, 'one update a frame: one x1 change in each of the 12 graphs, not one per move (' + mut.records + ')');
      await page.mouse.move(640, 5);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="node-telemetry-marker"][visibility="visible"]').length === 0, null, { timeout: 5000 });
      const left = await markers(page);
      assert(JSON.stringify(left.map((g) => [g.when, g.vals])) === JSON.stringify(rest.map((g) => [g.when, g.vals])), 'leaving: the values at rest again');
      assert(rec.gets.length === before, 'no request: ' + JSON.stringify(rec.gets.slice(before)));
      assert(errors.length === 0, 'page errors: ' + errors);
      await ctx.close();
    });
  }

  await step('the arrow keys step the marker through every graph; the live region says it; Escape clears; no history entry', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(page);
    const len = await page.evaluate(() => history.length);
    await page.focus('[data-graph="noise"] [data-testid="node-telemetry-plot"]');
    const m0 = await markers(page);
    assert(m0.every((g) => g.hair === 'visible') && distinct(m0.map((g) => g.when)) === 1, 'focus: the latest in all: ' + distinct(m0.map((g) => g.when)));
    for (let k = 0; k < 3; k++) await page.keyboard.press('ArrowLeft');
    const m3 = await markers(page);
    assert(distinct(m3.map((g) => g.when)) === 1, 'one moment');
    assert(await whenSecs(page, m0[0].when) - await whenSecs(page, m3[0].when) === 3 * HOUR, 'three readings back: ' + m0[0].when + ' → ' + m3[0].when);
    assert(m3[0].x < m0[0].x, 'the hairline moved left');
    const said = await page.textContent('[data-testid="node-telemetry-marker-said"]');
    assert(said.startsWith('Noise floor: ') && said.endsWith(m3[0].when) && await page.getAttribute('[data-testid="node-telemetry-marker-said"]', 'aria-live') === 'polite', 'said: ' + said);
    await page.keyboard.press('End');
    assert((await markers(page))[0].when === m0[0].when, 'End: the latest');
    await page.keyboard.press('Escape');
    assert((await markers(page)).every((g) => g.hair === 'hidden' && /^Latest · /.test(g.when)), 'Escape clears');
    assert(await page.evaluate(() => history.length) === len && rec.gets.length === 2, 'no history entry, no request');
    await ctx.close();
  });

  await step('Enter and a click look closer (365 d → the week, 7 d → the day, 24 h stays), one period GET each, the address follows; Back and Forward in place, one period GET each, no second mount', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(page, '?range=365d');
    await page.evaluate(() => { window.__ntvBox = document.querySelector('[data-testid="node-telemetry-view"]'); });
    const len0 = await page.evaluate(() => history.length);
    let r = reqs(rec);
    // Enter: ten days back from the latest, on Battery.
    await page.focus('[data-graph="battery"] [data-testid="node-telemetry-plot"]');
    for (let k = 0; k < 10; k++) await page.keyboard.press('ArrowLeft');
    const dayLabel = (await markers(page))[0].when;
    assert(/^\d{4}-\d\d-\d\d$/.test(dayLabel), 'a day: ' + dayLabel);
    let n = await drawn(page);
    await page.keyboard.press('Enter');
    await waitDrawn(page, ++n);
    await settle(page);
    let hp = await hashParams(page);
    const endWeek = Number(hp.end);
    assert(hp.range === '7d' && endWeek > 0, 'the address: ' + JSON.stringify(hp));
    assert(series(rec).slice(-1)[0] === '/api/gateway/telemetry/' + FIX + '/series?range=7d&end=' + endWeek, 'asked ' + series(rec).slice(-1)[0]);
    assert((endWeek - 3.5 * DAY) % DAY === DAY / 2, 'the week centred on a day’s middle (UTC noon): ' + endWeek);
    const centre = await page.evaluate((t) => window.NodeTelemetry.when(t).slice(0, 10), endWeek - 3.5 * DAY);
    assert(centre === dayLabel, 'on the day shown: ' + centre + ' / ' + dayLabel);
    assert(await page.evaluate(() => history.length) === len0 + 1, 'a new history entry');
    let r1 = reqs(rec);
    assert(r1.series === r.series + 1 && r1.today === r.today, 'Enter: one period GET, no other: ' + JSON.stringify([r, r1]));
    assert(await page.getAttribute(rangeBtn('7d'), 'aria-pressed') === 'true', '7 d pressed');
    assert(await focusedGraphId(page) === 'battery', 'the focus back on Battery: ' + await focusedGraphId(page));
    const mw = await markers(page);
    assert(mw.every((g) => g.hair === 'visible') && mw[0].when.startsWith(dayLabel), 'the marker on that day in every graph: ' + mw[0].when + ' / ' + dayLabel);
    // A click on Transmit airtime, at a quarter of the week: the day around it.
    await page.keyboard.press('Escape');
    const b = await plotBox(page, 'airtime');
    await page.mouse.move(atFrac(b, 0.25), b.y + b.height / 2);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="node-telemetry-marker"][visibility="visible"]').length === 12);
    const clickedAt = await whenSecs(page, (await markers(page))[2].when);
    r = reqs(rec);
    await page.mouse.click(atFrac(b, 0.25), b.y + b.height / 2);
    await waitDrawn(page, ++n);
    await settle(page);
    hp = await hashParams(page);
    const endDay = Number(hp.end);
    assert(hp.range === '24h' && endDay === clickedAt + 12 * HOUR, 'the day around the reading clicked: ' + JSON.stringify(hp) + ' clicked ' + clickedAt);
    assert(series(rec).slice(-1)[0] === '/api/gateway/telemetry/' + FIX + '/series?range=24h&end=' + endDay, 'asked ' + series(rec).slice(-1)[0]);
    r1 = reqs(rec);
    assert(r1.series === r.series + 1 && r1.today === r.today, 'a click: one period GET: ' + JSON.stringify([r, r1]));
    assert(await page.evaluate(() => history.length) === len0 + 2, 'another history entry');
    assert(await focusedGraphId(page) === 'airtime', 'the focus on Transmit airtime');
    assert(/every reading/.test(await page.textContent('[data-testid="node-telemetry-period"]')), 'every reading');
    // 24 h stays: a click shows the marker there, asks nothing.
    r = reqs(rec);
    await page.mouse.click(atFrac(b, 0.6), b.y + b.height / 2);
    await settle(page);
    assert(reqs(rec).series === r.series && (await hashParams(page)).range === '24h', '24 h stays');
    assert((await markers(page)).every((g) => g.hair === 'visible'), 'with the marker in every graph');
    // ◀ keeps replacing its entry.
    await ask(page, '[data-testid="node-telemetry-earlier"]');
    assert(await page.evaluate(() => history.length) === len0 + 2, '◀ adds no entry');
    // Back: the week again, in place.
    const back = async (want) => {
      const k = reqs(rec);
      const g = rec.gets.length;
      const nn = await drawn(page);
      await want.go();
      await waitDrawn(page, nn + 1);
      await settle(page);
      const k2 = reqs(rec);
      assert(k2.series === k.series + 1 && k2.today === k.today && rec.gets.length === g + 1, want.name + ': one period GET, nothing else: ' + JSON.stringify([k, k2]));
      assert(series(rec).slice(-1)[0] === '/api/gateway/telemetry/' + FIX + '/series?' + want.q, want.name + ' asked ' + series(rec).slice(-1)[0]);
      assert(await page.evaluate(() => document.querySelector('[data-testid="node-telemetry-view"]') === window.__ntvBox &&
        document.querySelectorAll('[data-testid="node-telemetry-view"]').length === 1), want.name + ': the same view, not mounted again');
      assert(await page.getAttribute(rangeBtn(want.q.split('&')[0].slice(6)), 'aria-pressed') === 'true', want.name + ': its range pressed');
    };
    await back({ name: 'Back', go: () => page.goBack(), q: 'range=7d&end=' + endWeek });
    await back({ name: 'Back again', go: () => page.goBack(), q: 'range=365d' });
    assert(/ · click a graph to look closer · /.test(await page.textContent('[data-testid="node-telemetry-period"]')), 'the note says a click looks closer');
    await back({ name: 'Forward', go: () => page.goForward(), q: 'range=7d&end=' + endWeek });
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  await step('375x560: a tap on a graph looks closer, the marker where it was tapped; at 24 h a tap shows the marker in every graph; nothing sideways', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 } });
    await open(page);
    const tapOn = async (graph, f) => {
      await page.$eval('[data-graph="' + graph + '"] [data-testid="node-telemetry-plot"]', (e) => e.scrollIntoView({ block: 'center' }));
      await page.waitForFunction((sel) => { // #2017: the scroll has stopped
        const e = document.querySelector(sel);
        if (!e) return false;
        const r = e.getBoundingClientRect(), k = [r.x, r.y, scrollY].join();
        const st = window.__e2eNtvStill = window.__e2eNtvStill && window.__e2eNtvStill.k === k ? window.__e2eNtvStill : { k, since: performance.now() };
        return performance.now() - st.since >= 150;
      }, '[data-graph="' + graph + '"] [data-testid="node-telemetry-plot"]', { timeout: 15000 });
      const b = await plotBox(page, graph);
      await page.touchscreen.tap(atFrac(b, f), b.y + b.height / 2);
    };
    let r = reqs(rec);
    let n = await drawn(page);
    await tapOn('noise', 0.5);
    await waitDrawn(page, ++n);
    await settle(page);
    const hp = await hashParams(page);
    assert(hp.range === '24h' && Number(hp.end) > 0, 'the day: ' + JSON.stringify(hp));
    const r1 = reqs(rec);
    assert(r1.series === r.series + 1 && r1.today === r.today, 'one period GET: ' + JSON.stringify([r, r1]));
    const m = await markers(page);
    assert(m.every((g) => g.hair === 'visible') && Math.abs(await whenSecs(page, m[4].when) - (Number(hp.end) - 12 * HOUR)) < 60, 'the marker at the moment tapped: ' + m[4].when);
    r = reqs(rec);
    await page.waitForTimeout(600); // #2017: kept: a negative check follows (24 h: no request)
    await tapOn('battery', 0.3);
    await settle(page);
    const m2 = await markers(page);
    assert(reqs(rec).series === r.series, '24 h: no request');
    assert(m2.every((g) => g.hair === 'visible') && distinct(m2.map((g) => g.when)) === 1 && [].concat(...m2.map((g) => g.vals)).every((v) => v !== '—'),
      'every graph shows the moment tapped, with values: ' + m2[0].when);
    assert(m2[0].when !== m[4].when, 'a new moment');
    await noSideways(page);
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  await step('a marker update across 12 graphs in the page: 200 key steps at 365 d and at 7 d, under 4 ms each on average', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 } });
    const out = [];
    await open(page, '?range=365d');
    for (const range of ['365d', '7d']) {
      if (range !== '365d') await ask(page, rangeBtn(range));
      await page.focus('[data-graph="noise"] [data-testid="node-telemetry-plot"]');
      // Each step updates all 12 graphs at once (keys are not deferred to a frame).
      const ms = await page.evaluate(() => {
        const s = document.querySelector('[data-graph="noise"] [data-testid="node-telemetry-plot"]');
        const runs = [];
        for (let run = 0; run < 3; run++) {
          const t0 = performance.now();
          for (let k = 0; k < 200; k++) s.dispatchEvent(new KeyboardEvent('keydown', { key: k % 50 < 25 ? 'ArrowLeft' : 'ArrowRight', bubbles: true }));
          runs.push((performance.now() - t0) / 200);
        }
        return Math.min(...runs);
      });
      out.push(range + ' ' + ms.toFixed(3) + ' ms');
      assert(ms < 4, range + ': ' + ms.toFixed(3) + ' ms an update');
    }
    console.log('    a marker update across 12 graphs (script, best of 3 x 200): ' + out.join(', '));
    await ctx.close();
  });

  // ── 13. Received and sent an hour ──────────────
  await step('Received and sent an hour: five lines, the sent two dashed (6 4, butt ends: a 4 px gap, not 2) with dashed legend keys; averaged, no band and no min to max in it', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(page);
    const g = await page.$eval('[data-graph="recvsent"]', (box) => ({
      title: box.querySelector('.ntv-panel-title').firstChild.textContent,
      hint: box.querySelector('.ntv-hint').textContent,
      lines: Array.from(box.querySelectorAll('.ntv-line')).map((p) => [p.parentNode.getAttribute('class'), p.getAttribute('class'), getComputedStyle(p).strokeDasharray, getComputedStyle(p).strokeLinecap]),
      keys: Array.from(box.querySelectorAll('.ntv-key')).map((k) => [k.className, getComputedStyle(k).borderTopStyle]),
      names: Array.from(box.querySelectorAll('.ntv-val-name')).map((n) => n.textContent.trim()),
    }));
    assert(g.title === 'Received and sent an hour' && g.hint === 'by flood and direct, with receive errors', 'title and hint: ' + JSON.stringify([g.title, g.hint]));
    // A round end adds half the stroke to each end of every dash: 6 4 would
    // draw 8 and leave a 2 px gap, and the dash alone tells sent from received.
    const want = [['ntv-s-flood', 'ntv-line', 'none', 'round'], ['ntv-s-direct', 'ntv-line', 'none', 'round'], ['ntv-s-flood', 'ntv-line ntv-dashed', '6px, 4px', 'butt'],
      ['ntv-s-direct', 'ntv-line ntv-dashed', '6px, 4px', 'butt'], ['ntv-s-c1', 'ntv-line', 'none', 'round']];
    assert(JSON.stringify(g.lines) === JSON.stringify(want), 'its lines: ' + JSON.stringify(g.lines));
    assert(JSON.stringify(g.keys.map((k) => k[1])) === JSON.stringify(['solid', 'solid', 'dashed', 'dashed', 'solid']), 'its legend keys: ' + JSON.stringify(g.keys));
    assert(JSON.stringify(g.names) === JSON.stringify(['Received flood', 'Received direct', 'Sent flood', 'Sent direct', 'Receive errors']), 'named: ' + g.names);
    assert(await page.locator('.ntv-dashed').count() === 2 && await page.locator('.ntv-key-dashed').count() === 2, 'a dashed line or key in another graph');
    // 30 d: six-hour averages. No band in it, Packets keeps its two; at the
    // marker its values say no lowest to highest, Packets' do.
    await ask(page, rangeBtn('30d'));
    assert(await page.locator('[data-graph="recvsent"] [data-testid="node-telemetry-band"]').count() === 0, 'a band in Received and sent');
    assert(await page.locator('[data-graph="packets"] [data-testid="node-telemetry-band"]').count() === 2, 'Packets without its bands');
    // It sits below the fold at 800 px: into view first (plotBox is in the viewport's terms).
    await page.$eval('[data-graph="recvsent"]', (g) => g.scrollIntoView({ block: 'center' }));
    const b = await plotBox(page, 'recvsent');
    await page.mouse.move(atFrac(b, 0.5), b.y + b.height / 2);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="node-telemetry-marker"][visibility="visible"]').length === 12, null, { timeout: 5000 });
    const read = await page.evaluate(() => {
      const of = (id) => Array.from(document.querySelectorAll('[data-graph="' + id + '"] .ntv-val')).map((v) => [v.querySelector('strong').textContent, v.querySelector('.ntv-val-range').textContent]);
      return { rs: of('recvsent'), pk: of('packets') };
    });
    assert(read.rs.length === 5 && read.rs.every(([v, r]) => v !== '—' && r === ''), 'Received and sent at the marker: ' + JSON.stringify(read.rs));
    assert(read.pk.every(([v, r]) => v !== '—' && / to /.test(r)), 'Packets at the marker: ' + JSON.stringify(read.pk));
    assert(rec.gets.length === 3, 'requests: ' + JSON.stringify(rec.gets));
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  await step('a list stored before the two were one graph (received and sent hidden) opens the view without Received and sent, its footnote and columns; the other settings kept', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => {
      if (sessionStorage.getItem('e2e-telemetry-view')) return;
      sessionStorage.setItem('e2e-telemetry-view', '1');
      localStorage.setItem('cs-theme-overrides', JSON.stringify({ nodeTelemetry: { perRow: 2, hiddenGraphs: ['received', 'sent'], openRange: '30d' } }));
    });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await waitDrawn(page, 1);
    await page.waitForSelector('[data-testid="node-telemetry-tile"]', { timeout: 10000 });
    await settle(page);
    assert(JSON.stringify(series(rec)) === JSON.stringify(['/api/gateway/telemetry/' + FIX + '/series?range=30d']), 'the opening range: ' + JSON.stringify(series(rec)));
    assert(await page.getAttribute('[data-testid="node-telemetry-topics"]', 'data-per-row') === '2', 'per row');
    const v = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="node-telemetry-graph"]')).map((g) => [g.getAttribute('data-graph'), g.hidden, !!g.querySelector('svg')]));
    assert(JSON.stringify(v.filter((x) => x[1]).map((x) => x[0])) === '["recvsent"]', 'hidden: ' + JSON.stringify(v));
    assert(v.filter((x) => !x[1]).length === 11 && v.filter((x) => !x[1]).every((x) => x[2]), 'the other 11 not drawn: ' + JSON.stringify(v));
    assert(!(await page.isVisible('[data-testid="node-telemetry-foot-flood"]')), 'its footnote shown');
    await page.click('[data-testid="node-telemetry-fold"] summary');
    await page.waitForSelector('[data-testid="node-telemetry-view-table"]');
    const head = await page.$$eval('[data-testid="node-telemetry-view-table"] thead th', (els) => els.map((e) => e.textContent));
    assert(head.length === 14 && head[13] === 'Receive errors' && !head.includes('Received by flood'), 'the table: ' + head);
    const set = await page.evaluate(() => window._customizerV2.nodeTelemetrySettings());
    assert(JSON.stringify(set) === '{"perRow":2,"hiddenGraphs":["recvsent"],"openRange":"30d"}', 'the settings read: ' + JSON.stringify(set));
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  // ── Screenshots ──────────────────────────────────────────────────────
  // For the owner: each shot of the view shows a flood-and-direct
  // graph and Transmit airtime with its 10 % line, in light and dark.
  if (SHOT_DIR) {
    await step('screenshots', async () => {
      // The page scrolled so that y is 64 px down, under the top bar where
      // it stays (it scrolls away on a phone).
      const scrollTo = (page, y) => page.evaluate((top) => { window.scrollTo(0, Math.max(0, top - 64)); }, y);
      const box = (page, graph) => page.$eval('[data-graph="' + graph + '"]', (e) => {
        const r = e.getBoundingClientRect();
        return { top: r.top + scrollY, bottom: r.bottom + scrollY };
      });
      const shot = async (vp, theme, range, name) => {
        const { ctx, page } = await newCtx({ viewport: vp, theme: theme });
        await open(page, range === '7d' ? '' : '?range=' + range);
        const air = await box(page, 'airtime');
        const recv = await box(page, 'recvsent');
        if (vp.width >= 600) {
          // Both in one screen when they fit, else the whole page.
          const fits = Math.max(air.bottom, recv.bottom) - Math.min(air.top, recv.top) + 80 <= vp.height;
          if (fits) await scrollTo(page, Math.min(air.top, recv.top));
          await page.screenshot({ path: path.join(SHOT_DIR, name + '.png'), fullPage: !fits });
        } else {
          // A phone's screen as it shows, one graph each: -a Transmit
          // airtime, -b Received and sent an hour.
          await scrollTo(page, air.top);
          await page.screenshot({ path: path.join(SHOT_DIR, name + '-a.png') });
          await scrollTo(page, recv.top);
          await page.screenshot({ path: path.join(SHOT_DIR, name + '-b.png') });
        }
        await ctx.close();
      };
      for (const theme of ['light', 'dark']) {
        for (const range of ['7d', 'all']) {
          await shot({ width: 1280, height: 800 }, theme, range, 'view-1280-' + theme + '-' + range);
          await shot({ width: 375, height: 560 }, theme, range, 'view-375-' + theme + '-' + range);
        }
      }
      for (const w of [1100, 900, 570]) await shot({ width: w, height: 800 }, 'light', '30d', 'view-' + w + '-light-30d');
      // The Telemetry button: the full page at 1280 and 375 px, the
      // side panel at 1280 and the slide-over at 900 (its widths), light
      // and dark.
      for (const theme of ['light', 'dark']) {
        for (const w of [1280, 375]) {
          const { ctx, page } = await newCtx({ viewport: { width: w, height: w < 600 ? 560 : 800 }, theme: theme });
          await page.goto(BASE + '/#/nodes/' + FIX, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.node-full-actions ' + BTN, { timeout: 15000 });
          await page.waitForTimeout(800);
          await page.$eval('.node-full-actions', (e) => e.scrollIntoView({ block: 'center' }));
          await page.waitForTimeout(300);
          await page.screenshot({ path: path.join(SHOT_DIR, 'button-page-' + w + '-' + theme + '.png') });
          await ctx.close();
        }
        {
          const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
          await nodesList(page, FIX);
          await openInPanel(page, rec, FIX);
          await page.screenshot({ path: path.join(SHOT_DIR, 'button-panel-1280-' + theme + '.png') });
          await ctx.close();
        }
        {
          // Clicked once the list page is quiet, as the step above does.
          const { ctx, page, rec } = await newCtx({ viewport: { width: 900, height: 800 }, theme: theme });
          await nodesList(page, FIX);
          await quiet(page, rec);
          await page.locator('tr[data-key="' + FIX + '"] td:visible').first().click();
          await page.waitForSelector('.slide-over-content ' + BTN, { timeout: 15000 });
          await quiet(page, rec);
          await page.waitForSelector('.slide-over-content ' + BTN, { timeout: 5000 });
          await page.screenshot({ path: path.join(SHOT_DIR, 'button-slideover-900-' + theme + '.png') });
          await ctx.close();
        }
      }
      // Customize, Theme > Telemetry graphs open, over the view.
      for (const theme of ['light', 'dark']) {
        const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
        await open(page);
        await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
        await scrollTo(page, (await box(page, 'recvsent')).top);
        await openThemeTab(page);
        const sum = page.locator('.cust-telemetry-colors > summary');
        await sum.click();
        await page.$eval('.cust-telemetry-colors', (d) => d.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(SHOT_DIR, 'theme-tab-telemetry-' + theme + '.png') });
        await ctx.close();
      }
      // The marker across the graphs at 1280 px, light and dark; at
      // 375 px after a tap (the day it opened, the marker where tapped);
      // the closer look's week (Enter at 365 d) and day (a click on it).
      for (const theme of ['light', 'dark']) {
        const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
        await open(page);
        await scrollTo(page, (await box(page, 'battery')).top - 40);
        const b = await plotBox(page, 'airtime');
        await page.mouse.move(atFrac(b, 0.62), b.y + b.height / 2);
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="node-telemetry-marker"][visibility="visible"]').length === 12);
        await page.screenshot({ path: path.join(SHOT_DIR, 'marker-1280-' + theme + '.png') });
        await ctx.close();
      }
      for (const theme of ['light', 'dark']) {
        const { ctx, page } = await newCtx({ viewport: { width: 375, height: 560 }, theme: theme });
        await open(page);
        await page.$eval('[data-graph="noise"] [data-testid="node-telemetry-plot"]', (e) => e.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(300);
        const b = await plotBox(page, 'noise');
        const n = await drawn(page);
        await page.touchscreen.tap(atFrac(b, 0.4), b.y + b.height / 2);
        await waitDrawn(page, n + 1);
        await page.waitForTimeout(400);
        await page.$eval('[data-graph="noise"]', (e) => e.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(SHOT_DIR, 'marker-375-' + theme + '-tap.png') });
        await ctx.close();
      }
      {
        const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: 'light' });
        await open(page, '?range=365d');
        await page.focus('[data-graph="battery"] [data-testid="node-telemetry-plot"]');
        for (let k = 0; k < 40; k++) await page.keyboard.press('ArrowLeft');
        let n = await drawn(page);
        await page.keyboard.press('Enter');
        await waitDrawn(page, ++n);
        await page.waitForTimeout(400);
        await scrollTo(page, 0);
        await page.screenshot({ path: path.join(SHOT_DIR, 'closer-week-1280-light.png') });
        const b = await plotBox(page, 'airtime');
        await page.mouse.move(atFrac(b, 0.3), b.y + b.height / 2);
        await page.mouse.click(atFrac(b, 0.3), b.y + b.height / 2);
        await waitDrawn(page, ++n);
        await page.waitForTimeout(400);
        await scrollTo(page, 0);
        await page.screenshot({ path: path.join(SHOT_DIR, 'closer-day-1280-light.png') });
        await ctx.close();
      }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
