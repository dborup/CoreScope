#!/usr/bin/env node
/* Issue #1916 — Analytics › Areas (DAGI): while the server holds less than
 * 24 h of traffic, a kommune's "Seen relay airtime, at least" is too low (a
 * share of a full 24 h), and the card says so.
 *
 * Against the real Go server. The overview request (GET
 * /api/analytics/dagi-area?kommune=0751) is the real answer with
 * partialWindow/coveredHours set as a server after a restart sends them,
 * and the list put in (or left empty, as the fixture has it). At 1280x800
 * (mouse) and 375x560 (touch), deep link to Aarhus:
 *   - 6.0 h with a list: the partial note under the card names the airtime
 *     list; the list shows the shared sentence under its "at least" note;
 *     the figures are the server's (not scaled); no sideways scroll;
 *   - 6.0 h with an empty list: the sentence and the empty line;
 *   - 24 h: neither the note nor the sentence.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SENTENCE = 'Seen airtime is a share of a full 24 h, so it is too low until the server holds 24 h.';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const DESKTOP = { name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false };
const PHONE = { name: '375x560', viewport: { width: 375, height: 560 }, touch: true };

function list() {
  const reps = [];
  for (let i = 0; i < 3; i++) reps.push({ publicKey: (i + 17).toString(16).repeat(32).slice(0, 64), name: 'Synthetic relay ' + (i + 1), seenAirtimePct: 0.81 - i * 0.1, observers: 3 });
  return reps;
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  console.log(`\n=== #1916 partial airtime note against ${BASE} ===\n`);
  const errors = [];

  // over: fields put into the real overview answer; reps: the list, or null for the real (empty) one.
  async function open(vp, over, reps) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch });
    await ctx.addInitScript(() => {
      try { ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen')); } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (e) => errors.push(vp.name + ': ' + String(e)));
    await ctx.route(/\/api\/analytics\/dagi-area\?/, async (route) => {
      const real = await (await route.fetch()).json();
      if (real.relayAirtime && reps) real.relayAirtime = Object.assign({}, real.relayAirtime, { repeaters: reps });
      route.fulfill({ json: Object.assign(real, over) });
    });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#dagiRelayAirtime', { state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-notices'));
    return { ctx, page };
  }
  const read = (page) => page.evaluate(() => {
    const vis = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
    const sec = document.querySelector('#dagiRelayAirtime');
    const line = sec.querySelector('.analytics-dagi-airtime-partial');
    const kids = Array.from(sec.children).map((c) => c.className);
    return {
      notes: Array.from(document.querySelectorAll('.analytics-dagi-notices p')).filter(vis).map((p) => p.textContent),
      line: line && vis(line) ? line.textContent : null,
      lineAfterNote: kids.indexOf('text-muted analytics-dagi-airtime-partial') === kids.indexOf('text-muted analytics-dagi-airtime-note') + 1,
      pct: Array.from(sec.querySelectorAll('.analytics-dagi-airtime-pct')).map((s) => s.textContent),
      empty: !!sec.querySelector('.analytics-dagi-airtime-empty'),
      sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth,
    };
  });

  for (const vp of [DESKTOP, PHONE]) {
    const w = vp.viewport.width;
    await step(vp.name + ' 6.0 h with a list: the note names the list, the list says it is too low, the figures as sent', async () => {
      const { ctx, page } = await open(vp, { partialWindow: true, coveredHours: 6.0 }, list());
      const s = await read(page);
      const note = s.notes.find((t) => /not 24 h/.test(t)) || '';
      assert(note === 'The server holds 6.0 h of traffic, not 24 h: the packet numbers and per-hour rates cover those hours, and the seen relay airtime list is too low until 24 h are loaded.', 'note ' + JSON.stringify(s.notes));
      assert(s.line === SENTENCE && s.lineAfterNote, 'the list\'s sentence ' + JSON.stringify(s));
      assert(s.pct.join('|') === '≥0.8%|≥0.7%|≥0.6%', 'figures ' + s.pct.join('|'));
      assert(s.sw <= w && s.bw <= w, 'sideways scroll ' + JSON.stringify({ sw: s.sw, bw: s.bw }));
      await ctx.close();
    });

    await step(vp.name + ' 6.0 h with an empty list: the sentence and the empty line, the note names the list', async () => {
      const { ctx, page } = await open(vp, { partialWindow: true, coveredHours: 6.0 }, null);
      const s = await read(page);
      assert(s.empty && s.pct.length === 0, 'the list is not empty ' + JSON.stringify(s));
      assert(s.line === SENTENCE, 'the empty list has no sentence ' + JSON.stringify(s));
      assert(s.notes.some((t) => /the seen relay airtime list is too low until 24 h are loaded\.$/.test(t)), 'note ' + JSON.stringify(s.notes));
      assert(s.sw <= w && s.bw <= w, 'sideways scroll');
      await ctx.close();
    });

    await step(vp.name + ' 24 h: no partial note, no sentence', async () => {
      const { ctx, page } = await open(vp, { partialWindow: false, coveredHours: 24 }, list());
      const s = await read(page);
      assert(!s.notes.some((t) => /not 24 h|too low/.test(t)), 'notes ' + JSON.stringify(s.notes));
      assert(s.line === null, 'sentence ' + s.line);
      await ctx.close();
    });
  }

  await step('no uncaught page error', async () => { assert(errors.length === 0, errors.join(' / ')); });
  await browser.close();
  console.log('\n#1916 partial airtime note: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
