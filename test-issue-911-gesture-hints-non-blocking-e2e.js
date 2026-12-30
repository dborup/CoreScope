/**
 * E2E (#911): a first-visit gesture hint never swallows a tap meant for a
 * page control.
 *
 * Cold start on a phone (nothing pre-seeded in localStorage, real touch
 * taps), at 375x560 and 360x640:
 *
 *   1. Home: with the tab-swipe hint up, no point of a hint outside its
 *      "Got it" button takes a tap, no control's middle is covered, and the
 *      first tap on "I know what I'm doing" (on a point the tab-swipe pill
 *      covers, where it does) reaches the button and dismisses that hint
 *      alone (on the chooser without Find your area: dagi answered off);
 *   1b. Home with Find your area above the chooser (#1326 M1, DAGI on): no
 *      hint shows there (#1491: every pill would cover a control), and a tap
 *      on the button's middle reaches it;
 *   2. Nodes: no hint at all on a phone (#1865: the drawer is off at
 *      <= 768 px; a tab swipe does nothing there; #1889: a row swipe opens
 *      no quick actions on a node row); the first tap on the search field
 *      focuses it and marks nothing seen;
 *   3. the real flow Home > More > Nodes: the taps on More and Nodes
 *      dismiss nothing; no hint shows on Nodes; the first tap on a node row
 *      opens the node; no hint follows onto the node page; Back to nodes
 *      takes the first tap there;
 *   3b. on Packets (#1889: where the row swipe works) the first tap on a
 *      row, on a point the row-swipe pill covers, opens the packet and
 *      dismisses that hint alone;
 *   4. the node page from a cold deep link shows no hint (no row or tab
 *      swipe there, and no edge swipe on a phone), and real taps on the
 *      claim controls work: height field, Get code, Start over;
 *   5. "Got it" takes the first tap while the hint fades in: the tap hits
 *      the button itself, not the page under it;
 *   6. one hint per slot (Packets: row swipe, not tab swipe as well), and
 *      no two pills overlap; a tap outside every pill and a scroll that
 *      starts on a pill dismiss nothing;
 *   7. "Got it" never lies on the middle of a control: with a control put
 *      where the button is, the hint moves and "Got it" still takes a tap;
 *   8. the probes themselves: a blocking hint and a covered control turn
 *      them red, so the suite cannot pass vacuously.
 *
 * Every check taps, or asks what a tap at a real coordinate would hit; none
 * asserts where a hint sits.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-911-gesture-hints-non-blocking-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { doubleTapWait } = require('./tests/e2e-tap');
// The fixture is freshened once per shard: pin the packets window so the rows
// the Packets cases tap do not depend on when this suite runs in it (#777).
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOW_WAIT_MS = 1600; // show delay 800 ms + fade-in, with margin
const HINT = '[data-gesture-hint]';
const VIEWPORTS = [
  { width: 375, height: 560, name: 'phone 375x560' },
  { width: 360, height: 640, name: 'phone 360x640' },
];
const REQ_ID = 'abcdef0123456789';
const CODE = '7KX9QM';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hintsShown = (page) => page.evaluate((H) =>
  Array.from(document.querySelectorAll(H)).map(e => e.getAttribute('data-gesture-hint')), HINT);

async function waitHints(page, ids) {
  await page.waitForFunction(({ H, ids }) => ids.every(id => document.querySelector(H + '[data-gesture-hint="' + id + '"]')),
    { H: HINT, ids }, { timeout: 10000 });
  await page.waitForTimeout(400); // past the 240 ms slide-in
}

// swallowed() reports every tap a hint takes away from the page. A point
// counts when a tap there hits something else with the hints present than
// with them hidden. It samples (a) a 6 px grid over each hint outside its
// "Got it" button, where every tap must reach the page, and (b) the middle
// of every visible control, which no part of a hint, the button included,
// may cover.
async function swallowed(page) {
  return page.evaluate((H) => {
    // #1865: a docked hint can wait hidden; a hidden hint takes no tap.
    const hints = Array.from(document.querySelectorAll(H)).filter(h => getComputedStyle(h).visibility !== 'hidden');
    const name = (t) => !t ? 'nothing' : t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') +
      (typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\s+/).join('.') : '');
    const pts = [];
    for (const h of hints) {
      const r = h.getBoundingClientRect();
      const b = h.querySelector('[data-gesture-hint-dismiss]').getBoundingClientRect();
      for (let x = r.left + 1; x < r.right; x += 6) {
        for (let y = r.top + 1; y < r.bottom; y += 6) {
          if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) continue;
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
          pts.push({ x, y, what: 'pill of ' + h.getAttribute('data-gesture-hint') });
        }
      }
    }
    const controls = Array.from(document.querySelectorAll(
      'a[href], button, input, select, textarea, [role="button"], [role="tab"], tr[data-action="select"]'))
      .filter(c => !c.closest(H));
    for (const c of controls) {
      const r = c.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      pts.push({ x, y, what: 'middle of ' + name(c) + ' "' + (c.getAttribute('aria-label') || c.textContent || '').trim().slice(0, 30) + '"', control: c });
    }
    const withHints = pts.map(p => document.elementFromPoint(p.x, p.y));
    const saved = hints.map(h => h.style.visibility);
    hints.forEach(h => { h.style.visibility = 'hidden'; });
    const without = pts.map(p => document.elementFromPoint(p.x, p.y));
    hints.forEach((h, i) => { h.style.visibility = saved[i]; });
    const bad = [];
    pts.forEach((p, i) => {
      const lost = p.control ? (p.control.contains(without[i]) && !p.control.contains(withHints[i]))
        : withHints[i] !== without[i];
      if (lost) bad.push(p.what + ' at (' + Math.round(p.x) + ',' + Math.round(p.y) + ') hits ' + name(withHints[i]) + ', not ' + name(without[i]));
    });
    return { hints: hints.length, points: pts.length, bad };
  }, HINT);
}
async function assertNothingSwallowed(page, where) {
  const s = await swallowed(page);
  assert(s.bad.length === 0, where + ': ' + s.bad.length + ' of ' + s.points + ' taps go to a hint: ' + s.bad.slice(0, 4).join('; '));
  return s;
}

// coveredPoint finds a point of the control that a hint's pill covers
// (outside its button), nearest the control's middle: the tap that a
// blocking hint would take. Null when no hint covers the control.
async function coveredPoint(page, sel) {
  return page.evaluate(({ H, sel }) => {
    const c = typeof sel === 'string' ? document.querySelector(sel) : sel;
    if (!c) return null;
    const r = c.getBoundingClientRect();
    const mx = r.left + r.width / 2, my = r.top + r.height / 2;
    let best = null;
    for (const h of document.querySelectorAll(H)) {
      if (getComputedStyle(h).visibility === 'hidden') continue; // #1865
      const p = h.querySelector('.gesture-hint-inner').getBoundingClientRect();
      const b = h.querySelector('[data-gesture-hint-dismiss]').getBoundingClientRect();
      for (let x = Math.max(r.left, p.left) + 2; x < Math.min(r.right, p.right) - 2; x += 3) {
        for (let y = Math.max(r.top, p.top) + 2; y < Math.min(r.bottom, p.bottom, innerHeight) - 2; y += 3) {
          if (x >= b.left - 2 && x <= b.right + 2 && y >= b.top - 2 && y <= b.bottom + 2) continue;
          const d = (x - mx) * (x - mx) + (y - my) * (y - my);
          if (!best || d < best.d) best = { x, y, d, hint: h.getAttribute('data-gesture-hint') };
        }
      }
    }
    return best;
  }, { H: HINT, sel });
}

// pillUnder names the hint whose pill (outside its "Got it") is on top at
// (x, y), i.e. the hint a tap there goes through; null for none.
async function pillUnder(page, x, y) {
  return page.evaluate(({ H, x, y }) => {
    for (const h of document.querySelectorAll(H)) {
      const inner = h.querySelector('.gesture-hint-inner');
      const p = inner.getBoundingClientRect();
      const b = h.querySelector('[data-gesture-hint-dismiss]').getBoundingClientRect();
      if (x < p.left || x > p.right || y < p.top || y > p.bottom) continue;
      if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) continue;
      const saved = inner.style.pointerEvents;
      inner.style.pointerEvents = 'auto';
      const t = document.elementFromPoint(x, y);
      inner.style.pointerEvents = saved;
      if (t && h.contains(t)) return h.getAttribute('data-gesture-hint');
    }
    return null;
  }, { H: HINT, x, y });
}

// tap is a finger tap at (x, y). A second tap within Chromium's double-tap
// window of the page's previous one (tests/e2e-tap.js) would be read as a
// double tap and lose its click, which a finger tapping More and then Nodes
// in the sheet never does: the window is waited out first.
const lastTapAt = new WeakMap();
async function tap(page, x, y) {
  const wait = doubleTapWait(lastTapAt.get(page), x, y, Date.now());
  if (wait > 0) await page.waitForTimeout(wait);
  await page.touchscreen.tap(x, y);
  lastTapAt.set(page, { x, y, t: Date.now() });
}

async function middleOf(page, sel) {
  await page.locator(sel).first().scrollIntoViewIfNeeded();
  const b = await page.locator(sel).first().boundingBox();
  assert(b, sel + ' has no box');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(err); process.exit(1); }
    console.log(`test-issue-911-gesture-hints-non-blocking-e2e.js: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`\n=== #911 gesture hints never swallow a tap, against ${BASE} ===\n`);

  const nodes = await (await fetch(BASE + '/api/nodes?limit=500')).json();
  const repeater = (nodes.nodes || []).find(n => n.role === 'repeater' && n.lat && n.lon && n.name);
  assert(repeater, 'fixture needs a positioned repeater');
  const PK = repeater.public_key;

  // A cold start: a fresh context, no init script, nothing in localStorage.
  // The antenna-claim API is answered here: the CI server runs with it off.
  async function coldPhone(vp) {
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height }, hasTouch: true, isMobile: true });
    await pinPacketsTimeWindow(ctx);
    const pathOf = u => new URL(u).pathname;
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r =>
      r.fulfill({ status: 200, contentType: 'application/json', body: '{"enabled":true}' }));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna-claims$/.test(pathOf(u)), r =>
      r.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({
        requestId: REQ_ID, code: CODE, expiresAt: Date.now() + 86400000, nameBudgetBytes: 23,
        suggestedName: 'Rpt ' + CODE }) }));
    await ctx.route(u => /^\/api\/antenna-claims\/requests\//.test(pathOf(u)), r =>
      r.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"pending"}' }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    return { ctx, page, errors };
  }
  const flags = (page) => page.evaluate(() => Object.keys(localStorage)
    .filter(k => k.indexOf('meshcore-gesture-hints-') === 0)
    .reduce((o, k) => { o[k.slice('meshcore-gesture-hints-'.length)] = localStorage.getItem(k); return o; }, {}));

  // #1326 M1: with DAGI on, Find your area sits above the chooser and the
  // buttons move up, clear of both pills. The tap-through case below needs
  // a pill over the button, so it runs on the chooser without the block
  // (/api/config/client answered with dagi false); the block's own screen
  // is checked in the next step (#1491: no hint shows there).
  async function dagiOff(ctx) {
    await ctx.route(u => new URL(u).pathname === '/api/config/client', async r => {
      const res = await r.fetch();
      const body = Object.assign(await res.json(), { dagi: false });
      await r.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }

  const homeCovered = [];
  for (const vp of VIEWPORTS) {
    await step(vp.name + ': Home, the first tap on "I know what I\'m doing" reaches it and dismisses only the hint it went through', async () => {
      const { ctx, page, errors } = await coldPhone(vp);
      await dagiOff(ctx);
      await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#chooseExp', { timeout: 15000 });
      assert(Object.keys(await flags(page)).length === 0, 'the cold start was not cold');
      await waitHints(page, ['tab-swipe']);
      await assertNothingSwallowed(page, 'Home');
      // At 360x640 the pill sits below the button: then the middle is tapped.
      const p = (await coveredPoint(page, '#chooseExp')) || Object.assign(await middleOf(page, '#chooseExp'), { hint: 'no' });
      if (p.hint !== 'no') homeCovered.push(vp.name);
      assert((await pillUnder(page, p.x, p.y)) === (p.hint === 'no' ? null : p.hint), 'the probes disagree on the pill at the tap');
      await tap(page, p.x, p.y);
      await page.waitForFunction(() => !document.getElementById('chooseExp'), null, { timeout: 3000 })
        .catch(() => { throw new Error('the tap at (' + Math.round(p.x) + ',' + Math.round(p.y) + ') on the ' + p.hint + ' pill did not reach the button'); });
      // Only the hint the tap went through is dismissed; the other stays up.
      const gone = p.hint === 'no' ? [] : [p.hint];
      const left = ['tab-swipe'].filter(id => gone.indexOf(id) < 0);
      assert((await hintsShown(page)).indexOf('edge-drawer') < 0, 'the edge-swipe hint shows on a phone');
      const shown = await hintsShown(page);
      assert(gone.every(id => shown.indexOf(id) < 0), 'the hint the tap went through is still up: ' + shown.join(','));
      assert(left.every(id => shown.indexOf(id) >= 0), 'a hint the tap did not touch went away: ' + shown.join(','));
      const f = await flags(page);
      assert(JSON.stringify(Object.keys(f).sort()) === JSON.stringify(gone) && gone.every(id => f[id] === 'seen'),
        'want only ' + JSON.stringify(gone) + ' marked as seen, got ' + JSON.stringify(f));
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });

    await step(vp.name + ': Home with Find your area above the chooser (#1326, #1491): no hint shows, the button is one tap', async () => {
      const { ctx, page, errors } = await coldPhone(vp);
      await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#homeAreaSlot #homeAreaInput', { timeout: 15000 });
      // The hints are scheduled 800 ms after the page settles.
      await page.waitForTimeout(2000);
      assert((await hintsShown(page)).length === 0, 'a hint shows on the first screen: ' + (await hintsShown(page)).join(','));
      const p = await middleOf(page, '#chooseExp');
      await tap(page, p.x, p.y);
      await page.waitForFunction(() => !document.getElementById('chooseExp'), null, { timeout: 3000 })
        .catch(() => { throw new Error('the tap on the middle of "I know what I\'m doing" did not reach it'); });
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });

    // #1865: no edge-swipe hint on a phone (the drawer is off at <= 768 px;
    // it used to lie over the search field): the first tap on the search
    // field dismisses nothing.
    await step(vp.name + ': Nodes, no hint at all; the first tap on the search field reaches it and marks nothing seen', async () => {
      const { ctx, page } = await coldPhone(vp);
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodeSearch', { timeout: 15000 });
      await page.waitForTimeout(SHOW_WAIT_MS);
      assert((await hintsShown(page)).length === 0, 'a hint shows on Nodes on a phone: ' + (await hintsShown(page)).join(','));
      await assertNothingSwallowed(page, 'Nodes');
      const p = await middleOf(page, '#nodeSearch');
      assert((await pillUnder(page, p.x, p.y)) === null, 'a pill lies over the search field');
      await tap(page, p.x, p.y);
      assert(await page.evaluate(() => document.activeElement && document.activeElement.id === 'nodeSearch'),
        'the first tap at (' + Math.round(p.x) + ',' + Math.round(p.y) + ') did not focus the search field');
      await page.keyboard.type('zz');
      assert((await page.inputValue('#nodeSearch')) === 'zz', 'typing after the first tap did not reach the search field');
      assert(JSON.stringify(await flags(page)) === '{}', 'a tap marked hints as seen: ' + JSON.stringify(await flags(page)));
      await ctx.close();
    });

    await step(vp.name + ': Home > More > Nodes, no hint there, a row opens on the first tap, no list hint follows, Back to nodes', async () => {
      const { ctx, page, errors } = await coldPhone(vp);
      // The chooser without Find your area, where the Home hints show (#1491).
      await dagiOff(ctx);
      await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
      await waitHints(page, ['tab-swipe']);
      let p = await middleOf(page, '[data-bottom-nav-tab="more"]');
      assert(await pillUnder(page, p.x, p.y) === null, 'More lies under a pill: this case assumes taps that miss every pill');
      await tap(page, p.x, p.y);
      await page.waitForSelector('[data-bottom-nav-more-route="nodes"]', { state: 'visible', timeout: 5000 });
      p = await middleOf(page, '[data-bottom-nav-more-route="nodes"]');
      assert(await pillUnder(page, p.x, p.y) === null, 'Nodes in the sheet lies under a pill: this case assumes taps that miss every pill');
      await tap(page, p.x, p.y);
      await page.waitForFunction(() => /^#\/nodes\/?(\?|$)/.test(location.hash), null, { timeout: 5000 })
        .catch(() => { throw new Error('the tap on Nodes in the More sheet did not open #/nodes'); });
      await page.waitForSelector('#nodesTable tbody tr[data-action="select"]', { timeout: 15000 });
      await page.waitForTimeout(SHOW_WAIT_MS);
      assert((await hintsShown(page)).length === 0, 'a hint shows on Nodes: ' + (await hintsShown(page)).join(','));
      assert(JSON.stringify(await flags(page)) === '{}', 'taps outside every pill marked hints as seen: ' + JSON.stringify(await flags(page)));
      await assertNothingSwallowed(page, 'Nodes after More');
      const key = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('#nodesTable tbody tr[data-action="select"]'));
        const row = rows[Math.min(3, rows.length - 1)];
        row.scrollIntoView({ block: 'center' });
        return row.getAttribute('data-key');
      });
      await page.waitForTimeout(200);
      p = await middleOf(page, '#nodesTable tbody tr[data-key="' + key + '"]');
      await tap(page, p.x, p.y);
      await page.waitForFunction((k) => location.hash.indexOf('#/nodes/' + k) === 0, key, { timeout: 5000 })
        .catch(() => { throw new Error('the first tap at (' + Math.round(p.x) + ',' + Math.round(p.y) + ') on the row did not open the node'); });
      await page.waitForSelector('#nodeBackBtn', { timeout: 15000 });
      await page.waitForTimeout(SHOW_WAIT_MS);
      const shown = await hintsShown(page);
      assert(shown.indexOf('row-swipe') < 0 && shown.indexOf('tab-swipe') < 0, 'a list hint followed onto the node page: ' + shown.join(','));
      await assertNothingSwallowed(page, 'node page');
      p = await middleOf(page, '#nodeBackBtn');
      await tap(page, p.x, p.y);
      await page.waitForFunction(() => /^#\/nodes\/?(\?|$)/.test(location.hash), null, { timeout: 5000 })
        .catch(() => { throw new Error('the first tap on Back to nodes did not go back'); });
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });

    await step(vp.name + ': node page from a cold deep link, no hint, real taps on height, Get code and Start over', async () => {
      const { ctx, page } = await coldPhone(vp);
      await page.goto(BASE + '/#/nodes/' + PK + '?section=node-antenna', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="antenna-claim"]:visible', { timeout: 15000 });
      // The row and tab swipes do nothing on a node page, and the edge swipe
      // does nothing on a phone (#1865), so no hint shows here.
      await page.waitForTimeout(2 * SHOW_WAIT_MS);
      const shown = await hintsShown(page);
      assert(shown.length === 0, 'want no hint on the node page, shown: ' + shown.join(','));
      await assertNothingSwallowed(page, 'claim section');
      // #1306: the code form is folded behind "Claim this node".
      let p = await middleOf(page, '[data-testid="ac-claim-open"]');
      await tap(page, p.x, p.y);
      await page.waitForSelector('[data-testid="ac-height"]:visible', { timeout: 5000 })
        .catch(() => { throw new Error('the tap on Claim this node did not open the form'); });
      p = await middleOf(page, '[data-testid="ac-height"]');
      await tap(page, p.x, p.y);
      await page.keyboard.type('18.5');
      assert((await page.inputValue('[data-testid="ac-height"]')) === '18.5', 'the first tap did not focus the height field');
      // #1306 M4: Next (step 1 → 2), then Get code.
      p = await middleOf(page, '[data-testid="ac-next"]');
      await tap(page, p.x, p.y);
      await page.waitForSelector('[data-testid="ac-submit"]:visible', { timeout: 5000 })
        .catch(() => { throw new Error('the tap on Next did not open step 2'); });
      p = await middleOf(page, '[data-testid="ac-submit"]');
      await tap(page, p.x, p.y);
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 5000 });
      assert((await page.textContent('[data-testid="ac-code"]')) === CODE, 'Get code did not show the code');
      p = await middleOf(page, '[data-testid="ac-new"]');
      await tap(page, p.x, p.y);
      await page.waitForSelector('[data-testid="ac-height"]', { timeout: 5000 })
        .catch(() => { throw new Error('the tap on Start over did not bring the height field back'); });
      await ctx.close();
    });

    // #1889: the row swipe works on Packets only, so the tap through its pill
    // is checked there (a single-row packet, where a tap selects it).
    await step(vp.name + ': Packets, a row under the row-swipe pill opens on the first tap and dismisses that hint alone', async () => {
      const { ctx, page, errors } = await coldPhone(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#pktBody tr[data-hash]', { timeout: 20000 });
      await waitHints(page, ['row-swipe']);
      await page.waitForTimeout(700); // past the slide-in and a placement poll: the pill is where it stays
      // Bring a row under the pill the way a user's scroll would, without a tap.
      await page.evaluate((H) => {
        const pill = document.querySelector(H + '[data-gesture-hint="row-swipe"] .gesture-hint-inner').getBoundingClientRect();
        const rows = Array.from(document.querySelectorAll('#pktBody tr[data-action="select-hash"]'));
        // The first row below the pill's middle: the scroll brings it up (a
        // row above it could only be brought down, past the top of the list).
        const mid = pill.top + pill.height / 2;
        const row = rows.find(r => r.getBoundingClientRect().top + r.getBoundingClientRect().height / 2 > mid + 20) || rows[rows.length - 1];
        let s = row.parentElement;
        while (s && !(s.scrollHeight > s.clientHeight && /(auto|scroll)/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
        s = s || document.scrollingElement;
        const r = row.getBoundingClientRect();
        s.scrollTop += (r.top + r.height / 2) - mid;
      }, HINT);
      await page.waitForTimeout(700); // the scroll settles and the pills are placed again
      // The pill keeps off a control's middle, so the row it covers is one of
      // the few that reach into it: the first row with a point under the pill.
      const hashes = await page.evaluate((H) => {
        const pill = document.querySelector(H + '[data-gesture-hint="row-swipe"] .gesture-hint-inner').getBoundingClientRect();
        return Array.from(document.querySelectorAll('#pktBody tr[data-action="select-hash"]'))
          .filter(r => { const b = r.getBoundingClientRect(); return b.bottom > pill.top && b.top < pill.bottom; })
          .map(r => r.getAttribute('data-hash'));
      }, HINT);
      let p = null, rowKey = null;
      for (const h of hashes) {
        p = await coveredPoint(page, '#pktBody tr[data-action="select-hash"][data-hash="' + h + '"]');
        if (p && p.hint === 'row-swipe') { rowKey = h; break; }
      }
      assert(rowKey, 'the row-swipe pill does not cover a row, so this case would prove nothing (rows near it: ' + hashes.length + ')');
      await assertNothingSwallowed(page, 'Packets with a row under the pill');
      await tap(page, p.x, p.y);
      await page.waitForFunction((k) => location.hash.indexOf('#/packets/' + k) === 0, rowKey, { timeout: 5000 })
        .catch(() => { throw new Error('the first tap at (' + Math.round(p.x) + ',' + Math.round(p.y) + ') on the row did not open the packet'); });
      assert((await flags(page))['row-swipe'] === 'seen', 'the tap through the row-swipe pill did not dismiss it');
      assert(Object.keys(await flags(page)).length === 1, 'the tap dismissed more than that hint: ' + JSON.stringify(await flags(page)));
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });

    await step(vp.name + ': "Got it" works on the first tap, also while the hint fades in', async () => {
      const { ctx, page } = await coldPhone(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-gesture-hint="row-swipe"]', { timeout: 10000 });
      // Tap as soon as the hint exists: the fade-in has just started.
      await page.evaluate(() => {
        window.__t911Click = null;
        window.addEventListener('click', (e) => { window.__t911Click = !!(e.target.closest && e.target.closest('[data-gesture-hint-dismiss]')); }, { capture: true, once: true });
      });
      const b = await page.locator('[data-gesture-hint="row-swipe"] [data-gesture-hint-dismiss]').boundingBox();
      assert(b && b.width > 0 && b.height >= 32, 'the button has no usable box: ' + JSON.stringify(b));
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      // The tap must hit "Got it" itself: a tap that fell through to the page
      // would also remove the hint (through its pill), and so prove nothing.
      const hit = await page.evaluate(({ x, y }) => { const t = document.elementFromPoint(x, y); return !!(t && t.closest('[data-gesture-hint-dismiss]')); }, { x, y });
      assert(hit, 'a tap at the middle of "Got it" does not hit the button');
      await tap(page, x, y);
      await page.waitForFunction(() => !document.querySelector('[data-gesture-hint="row-swipe"]'), null, { timeout: 2000 });
      assert(await page.evaluate(() => window.__t911Click) === true, 'the tap\'s click did not go to "Got it"');
      const f = await flags(page);
      assert(f['row-swipe'] === 'seen', 'the dismissal was not stored: ' + JSON.stringify(f));
      await ctx.close();
    });

    await step(vp.name + ': Packets, the row and tab swipes share a slot: one hint shows there, and no two pills overlap', async () => {
      const { ctx, page } = await coldPhone(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await waitHints(page, ['row-swipe']);
      await page.waitForTimeout(SHOW_WAIT_MS);
      const r = await page.evaluate((H) => Array.from(document.querySelectorAll(H)).map((h) => {
        const b = h.querySelector('.gesture-hint-inner').getBoundingClientRect();
        return { id: h.getAttribute('data-gesture-hint'), l: b.left, t: b.top, r: b.right, b: b.bottom };
      }), HINT);
      assert(r.every(h => h.id !== 'tab-swipe'), 'the tab-swipe hint shows next to the row-swipe one: ' + JSON.stringify(r));
      for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) {
        const a = r[i], c = r[j];
        assert(a.r <= c.l || c.r <= a.l || a.b <= c.t || c.b <= a.t, a.id + ' and ' + c.id + ' overlap');
      }
      await ctx.close();
    });

    await step(vp.name + ': a tap outside every pill and a scroll that starts on a pill dismiss nothing', async () => {
      const { ctx, page } = await coldPhone(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#pktBody tr[data-hash]', { timeout: 20000 });
      await waitHints(page, ['row-swipe']);
      // A tap on a control no pill lies over: a field put at the top of the
      // page (Packets' own filters are folded away on a phone), a no-op for
      // the hints.
      await page.evaluate(() => {
        const f = document.createElement('input');
        f.id = 't911Free';
        f.setAttribute('aria-label', 'free field');
        f.style.cssText = 'position:fixed;z-index:1;left:40px;top:64px;width:200px;height:36px';
        document.body.appendChild(f);
      });
      const free = await page.evaluate((H) => {
        const pills = Array.from(document.querySelectorAll(H + ' .gesture-hint-inner')).map(e => e.getBoundingClientRect());
        for (const c of document.querySelectorAll('#t911Free')) {
          const r = c.getBoundingClientRect();
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          if (!r.width || y < 0 || y > innerHeight) continue;
          if (pills.some(p => x >= p.left - 4 && x <= p.right + 4 && y >= p.top - 4 && y <= p.bottom + 4)) continue;
          if (document.elementFromPoint(x, y) !== c && !c.contains(document.elementFromPoint(x, y))) continue;
          return { x, y };
        }
        return null;
      }, HINT);
      assert(free, 'no control outside the pills to tap');
      await tap(page, free.x, free.y);
      await page.waitForTimeout(300);
      assert(JSON.stringify(await flags(page)) === '{}', 'a tap outside every pill marked hints as seen: ' + JSON.stringify(await flags(page)));
      assert((await hintsShown(page)).length === 1, 'a tap outside every pill removed a hint: ' + (await hintsShown(page)).join(','));
      // A touch scroll whose first touch lands on the row-swipe pill.
      const pill = await page.locator('[data-gesture-hint="row-swipe"] .gesture-hint-inner').boundingBox();
      const sx = pill.x + 24, sy = pill.y + pill.height / 2;
      assert(await pillUnder(page, sx, sy) === 'row-swipe', 'the scroll would not start on the pill');
      const scrolled = await page.evaluate(() => {
        const t = document.querySelector('#pktBody');
        let s = t && t.parentElement;
        while (s && !(s.scrollHeight > s.clientHeight && /(auto|scroll)/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
        s = s || document.scrollingElement;
        window.__t911Scroller = s;
        return s.scrollTop;
      });
      // A real touch drag: the browser scrolls and cancels the pointer.
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y: sy }] });
      for (let i = 1; i <= 10; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: sx, y: sy - 12 * i }] });
        await page.waitForTimeout(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(300);
      const after = await page.evaluate(() => window.__t911Scroller.scrollTop);
      assert(after > scrolled, 'the gesture did not scroll (' + scrolled + ' -> ' + after + '), so this case would prove nothing');
      assert(JSON.stringify(await flags(page)) === '{}', 'a scroll marked hints as seen: ' + JSON.stringify(await flags(page)));
      const shown = await hintsShown(page);
      assert(shown.indexOf('row-swipe') >= 0, 'a scroll that started on the row-swipe pill removed it: ' + shown.join(','));
      await ctx.close();
    });

    await step(vp.name + ': "Got it" never lies on a control\'s middle: the hint moves off a control put under it', async () => {
      const { ctx, page } = await coldPhone(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#pktBody tr[data-hash]', { timeout: 20000 });
      await waitHints(page, ['row-swipe']);
      // A control where each "Got it" is, as a different font or data puts
      // one there (CI's layout put Domestic under the row-swipe button).
      const before = await page.evaluate((H) => Array.from(document.querySelectorAll(H)).map((h) => {
        const b = h.querySelector('[data-gesture-hint-dismiss]').getBoundingClientRect();
        const c = document.createElement('button');
        c.type = 'button';
        c.className = 't911-under';
        c.setAttribute('data-under', h.getAttribute('data-gesture-hint'));
        c.textContent = 'Under';
        c.style.cssText = 'position:fixed;z-index:1;width:72px;height:44px;left:' + (b.left + b.width / 2 - 36) + 'px;top:' + (b.top + b.height / 2 - 22) + 'px';
        document.body.appendChild(c);
        return { id: h.getAttribute('data-gesture-hint'), x: b.left + b.width / 2, y: b.top + b.height / 2 };
      }), HINT);
      assert(before.length === 1, 'want one hint, got ' + JSON.stringify(before));
      await page.waitForTimeout(700); // more than one placement poll
      await assertNothingSwallowed(page, 'Packets with a control under "Got it"');
      for (const h of before) {
        const b = await page.locator('[data-gesture-hint="' + h.id + '"] [data-gesture-hint-dismiss]').boundingBox();
        assert(b && await page.locator('[data-gesture-hint="' + h.id + '"]').isVisible(), h.id + ' is not shown any more');
        const x = b.x + b.width / 2, y = b.y + b.height / 2;
        assert(Math.abs(x - h.x) + Math.abs(y - h.y) > 1, h.id + '\'s "Got it" did not move off the control');
        const hit = await page.evaluate(({ x, y }) => { const t = document.elementFromPoint(x, y); return !!(t && t.closest('[data-gesture-hint-dismiss]')); }, { x, y });
        assert(hit, h.id + '\'s "Got it" does not take a tap where it moved to');
        await tap(page, x, y);
        await page.waitForFunction((id) => !document.querySelector('[data-gesture-hint="' + id + '"]'), h.id, { timeout: 2000 });
      }
      const f = await flags(page);
      assert(f['row-swipe'] === 'seen', 'the moved "Got it" tap was not stored: ' + JSON.stringify(f));
      await ctx.close();
    });
  }

  await step('Home: at least one phone size tapped "I know what I\'m doing" through a pill', async () => {
    assert(homeCovered.length > 0, 'no hint covered the button at either size, so the Home case proved nothing');
  });

  await step('probe self-check: a blocking hint and a covered control are both caught', async () => {
    const { ctx, page } = await coldPhone(VIEWPORTS[0]);
    await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#pktBody tr[data-hash]', { timeout: 20000 });
    await waitHints(page, ['row-swipe']);
    // Packets' own filter fields are folded away on a phone: a field of the test's own.
    await page.evaluate(() => {
      const f = document.createElement('input');
      f.id = 't911Field';
      f.setAttribute('aria-label', 'probe field');
      f.style.cssText = 'position:fixed;z-index:1;left:40px;top:64px;width:200px;height:36px';
      document.body.appendChild(f);
    });
    await page.addStyleTag({ content: '.gesture-hint-inner { pointer-events: auto !important }' });
    const s = await swallowed(page);
    assert(s.bad.some(b => /^pill of row-swipe/.test(b)), 'a blocking pill was not caught: ' + JSON.stringify(s));
    await page.addStyleTag({ content: '.gesture-hint-inner { pointer-events: none !important }' });
    // The hints' placement would move the button off the field again (the
    // product at work): pin the hints so that only the probe is under test.
    // No animation or transform either: they would make the fixed button
    // sit relative to the hint, not the page.
    await page.addStyleTag({ content: '[data-gesture-hint] { translate: none !important; transform: none !important; animation: none !important }' });
    await page.evaluate(() => {
      const c = document.getElementById('t911Field').getBoundingClientRect();
      const b = document.querySelector('[data-gesture-hint="row-swipe"] [data-gesture-hint-dismiss]');
      b.style.cssText += ';position:fixed;left:' + (c.left + c.width / 2 - 20) + 'px;top:' + (c.top + c.height / 2 - 20) + 'px';
    });
    const s2 = await swallowed(page);
    assert(s2.bad.some(b => /middle of input#t911Field/.test(b)), 'a button over the search field was not caught: ' + JSON.stringify(s2));
    await ctx.close();
  });

  await browser.close();
  console.log(`\ntest-issue-911-gesture-hints-non-blocking-e2e.js: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
