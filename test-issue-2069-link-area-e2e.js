#!/usr/bin/env node
/* #2069 — an area from a link filters only the page it opens; only a choice
 * in the control is saved; Live shows the area in force with a clear.
 *
 * Against the real Go server and its real GET /api/config/dagi. The fixture
 * has no node in Denmark, so GET /api/nodes/{pk} is answered in the browser:
 * the real answer for a positioned fixture node with node.place added
 * (2765 Smørum, Egedal Kommune), so its page shows the postnummer link.
 *
 * At 1280x800 (mouse) and 375x560 (touch), each from a cold start (a fresh
 * context, empty storage), with real clicks and taps only:
 *   1. the node page's postnummer: #/nodes?postnr=2765 filters the list,
 *      and nothing is written to localStorage;
 *   2. the menu's Live, Packets and Map: plain hashes, no area selected, no
 *      chip on Live; Back to the linked page and a reload show 2765 again,
 *      still unsaved; a new visit (a new tab on #/live) has no area;
 *   3. a pick in the control on the linked page (Aarhus) is saved; the
 *      menu's Live shows the chip "Kommune: Aarhus" under the header, inside
 *      the viewport, clear of the feed, the counters and the timeline, with
 *      a 44 px clear on touch named "Clear the Danish area filter";
 *   4. with that saved choice, the place link again filters by 2765 and the
 *      menu's Live brings Aarhus back (the saved choice is not dropped);
 *   5. the chip's clear (a real tap/click) clears and saves: no chip, no
 *      area in the hash or storage, focus on the controls' toggle;
 *   6. fullscreen: the chip shows, and after its clear focus goes to the
 *      header bar (the controls' toggle is hidden there);
 *   7. kiosk: #/live?kiosk=1&kommune=0751 shows no chip and saves nothing;
 *   8. phone (PR#2070 review F1): a node tapped in the linked list opens
 *      #/nodes/<pk>?postnr=2765, and the node page's Back, Escape and
 *      "Back to Nodes" return to #/nodes?postnr=2765, still unsaved; so
 *      does a desktop pane link (#/nodes?postnr=2765&node=<pk>);
 *   9. desktop (review F2): closing the pane (Escape, its ✕) and the
 *      slide-over (900 px) writes #/nodes?postnr=2765, and a reload keeps
 *      the area; Details and "Open full detail" carry it to the full page,
 *      whose Back returns to the linked list;
 *  10. desktop (review F3): RF Health's range keeps 2765 in the URL, so the
 *      Overview tab and a reload stay filtered by it;
 *  11. a node page opened from elsewhere (#/nodes/<pk>) goes back to plain
 *      #/nodes, as before.
 * The fixture has no node in 2765 either, so the list's request with
 * postnr=2765 is answered in the browser with PK (and PK2, whose detail
 * request fails, for the error card's "Back to Nodes").
 * Screenshots go to $E2E_SHOTS when set. Nothing is written to the server.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2069-link-area-e2e.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const SMORUM = { postnummer: { code: '2765', name: 'Smørum' }, kommune: { code: '0240', name: 'Egedal' } };
const LS = 'meshcore-dagi-filter';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [
  { name: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, touch: false },
  { name: '375x560 touch', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, touch: true },
];

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
}

// A real click (mouse) or finger tap (touch) on the middle of sel, once it
// holds still and nothing covers it.
async function press(page, sel, touch, minHeight) {
  if (touch) { await tapWhenSettled(page, sel, { minHeight: minHeight == null ? 44 : minHeight }); return; }
  let last = null;
  for (let i = 0; i < 50; i++) {
    const b = await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el || !el.getClientRects().length) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return { x, y, hit: el.contains(document.elementFromPoint(x, y)) };
    }, sel);
    if (b && b.hit && last && Math.abs(last.x - b.x) < 0.5 && Math.abs(last.y - b.y) < 0.5) { await page.mouse.click(b.x, b.y); return; }
    last = b;
    await page.waitForTimeout(100);
  }
  throw new Error(sel + ' never settled uncovered');
}

// The menu link to route: the top nav at 1280, the bottom nav on a phone.
function menuSel(vp, route) {
  return vp.touch ? '[data-bottom-nav-tab="' + route + '"]' : '.top-nav .nav-link[data-route="' + route + '"]';
}

const saved = (page) => page.evaluate((k) => localStorage.getItem(k), LS);
const selected = (page) => page.evaluate(() => {
  const s = window.DagiFilter && window.DagiFilter.getSelected();
  return s ? s.param + '=' + s.code : '';
});
async function waitHash(page, re) {
  await page.waitForFunction((src) => new RegExp(src).test(location.hash), re.source, { timeout: 10000 })
    .catch(async () => { throw new Error('hash ' + await page.evaluate(() => location.hash) + ' does not match ' + re); });
}
async function waitSelected(page, want) {
  await page.waitForFunction((w) => {
    const s = window.DagiFilter && window.DagiFilter.getSelected();
    return (s ? s.param + '=' + s.code : '') === w;
  }, want, { timeout: 10000 }).catch(async () => { throw new Error('selected "' + await selected(page) + '", want "' + want + '"'); });
}
// Live's page is up: its header and the DAGI config check are done.
async function liveReady(page) {
  await page.waitForSelector('#liveHeader', { state: 'attached', timeout: 15000 });
  await page.waitForFunction(() => window.DagiFilter && window.DagiFilter.enabled && true, null, { timeout: 10000 });
  await page.evaluate(() => window.DagiFilter.enabled());
  await page.waitForTimeout(300); // the chip renders on the same resolved promise
}
async function chipState(page) {
  return page.evaluate(() => {
    const chip = document.getElementById('liveAreaChip');
    if (!chip) return { exists: false };
    const vis = (e) => { if (!e) return null; const st = getComputedStyle(e); if (st.display === 'none' || st.visibility === 'hidden') return null; const b = e.getBoundingClientRect(); return b.width && b.height ? b : null; };
    const box = vis(chip);
    const btn = document.getElementById('liveAreaChipClear');
    const bb = btn.getBoundingClientRect();
    const hit = (a, c) => !!(a && c && a.left < c.right && c.left < a.right && a.top < c.bottom && c.top < a.bottom);
    const over = [];
    const others = { feed: '#liveFeed', counters: '.live-header-critical', stats: '.live-stats-row', timeline: '.vcr-bar' };
    Object.keys(others).forEach((k) => { if (hit(box, vis(document.querySelector(others[k])))) over.push(k); });
    return {
      exists: true, shown: !!box, label: document.getElementById('liveAreaChipLabel').textContent,
      btnW: bb.width, btnH: bb.height, name: btn.getAttribute('aria-label'), group: chip.getAttribute('aria-label'),
      inside: !!box && box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight, over,
    };
  });
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (e) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error('Chromium unavailable: ' + e.message); process.exit(1); }
    console.log('SKIP: Chromium unavailable: ' + e.message); process.exit(0);
  }
  console.log('\n=== #2069 a link\'s area is not saved, against ' + BASE + ' ===\n');
  const nodes = (await (await fetch(BASE + '/api/nodes?limit=500')).json()).nodes || [];
  const PK = (nodes.find((n) => n.role === 'repeater' && n.lat && n.lon) || {}).public_key;
  assert(PK, 'the fixture needs a positioned repeater');
  const detailRe = new RegExp('/api/nodes/' + PK + '(\\?.*)?$');
  const PK2 = (nodes.find((n) => n.public_key !== PK && n.role === 'repeater') || {}).public_key;
  assert(PK2, 'the fixture needs a second repeater');
  const failRe = new RegExp('/api/nodes/' + PK2 + '(\\?.*)?$');

  for (const vp of VIEWPORTS) {
    const label = vp.name;
    const ctx = await browser.newContext(vp.opts);
    await ctx.route((url) => detailRe.test(url.pathname + url.search), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.node = Object.assign({}, body.node, { place: SMORUM });
      await route.fulfill({ response: res, body: JSON.stringify(body), headers: Object.assign({}, res.headers(), { 'content-type': 'application/json' }) });
    });
    // The linked list: the real answer without the area, cut to PK and PK2.
    await ctx.route((url) => url.pathname === '/api/nodes' && url.searchParams.get('postnr') === '2765', async (route) => {
      const u = new URL(route.request().url());
      u.searchParams.delete('postnr');
      const res = await route.fetch({ url: u.toString() });
      const body = await res.json();
      body.nodes = (body.nodes || []).filter((n) => n.public_key === PK || n.public_key === PK2);
      body.total = body.nodes.length;
      await route.fulfill({ response: res, body: JSON.stringify(body), headers: Object.assign({}, res.headers(), { 'content-type': 'application/json' }) });
    });
    await ctx.route((url) => failRe.test(url.pathname + url.search), (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"e2e"}' }));
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const tapPlace = async () => {
      await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#row-node-place a.node-place-postnr');
      await page.waitForTimeout(700); // the boot theme refresh draws the row once more
      await press(page, '#row-node-place a.node-place-postnr', vp.touch, 10);
      await waitHash(page, /^#\/nodes\?postnr=2765$/);
      await waitSelected(page, 'postnr=2765');
    };

    await step(label + ': a tap on the node\'s postnummer filters the list and saves nothing', async () => {
      await tapPlace();
      assert(await saved(page) === null, 'saved ' + await saved(page));
      await page.waitForSelector('#nodesDagiFilter .dagi-trigger', { state: 'visible' });
      const t = await page.evaluate(() => document.querySelector('#nodesDagiFilter .dagi-trigger-label').textContent);
      assert(t === 'Postnr: 2765 Smørum', 'trigger ' + t);
    });

    await step(label + ': the menu\'s Live, Packets and Map open unfiltered; Live has no chip', async () => {
      for (const r of ['live', 'packets', 'map']) {
        await press(page, menuSel(vp, r), vp.touch);
        await waitHash(page, new RegExp('^#/' + r + '$'));
        await waitSelected(page, '');
        if (r === 'live') {
          await liveReady(page);
          const c = await chipState(page);
          assert(c.exists && !c.shown, 'a chip with no area: ' + JSON.stringify(c));
          assert(await page.evaluate(() => location.hash) === '#/live', 'Live wrote an area into its hash');
        }
      }
      assert(await saved(page) === null, 'saved ' + await saved(page));
    });

    await step(label + ': Back to the linked page and a reload show 2765 again, still unsaved', async () => {
      await page.goBack(); await page.goBack(); await page.goBack();
      await waitHash(page, /^#\/nodes\?postnr=2765$/);
      await waitSelected(page, 'postnr=2765');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitSelected(page, 'postnr=2765');
      assert(await saved(page) === null, 'saved ' + await saved(page));
      const p2 = await ctx.newPage();
      await p2.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
      await liveReady(p2);
      assert(await selected(p2) === '', 'a new visit has ' + await selected(p2));
      assert(!(await chipState(p2)).shown, 'a new visit shows a chip');
      await p2.close();
    });

    await step(label + ': a pick in the control on the linked page is saved; Live shows its chip', async () => {
      await page.waitForSelector('#nodesDagiFilter .dagi-trigger', { state: 'visible' });
      await press(page, '#nodesDagiFilter .dagi-trigger', vp.touch);
      await press(page, '.dagi-search', vp.touch);
      await page.keyboard.type('aarhus', { delay: 30 });
      await page.waitForFunction(() => Array.from(document.querySelectorAll('.dagi-option')).some((o) => !o.hidden && o.offsetParent && o.textContent === 'Aarhus'));
      await page.evaluate(() => Array.from(document.querySelectorAll('.dagi-option')).find((o) => !o.hidden && o.textContent === 'Aarhus').setAttribute('data-e2e', 'aarhus'));
      await press(page, '[data-e2e="aarhus"]', vp.touch);
      await waitSelected(page, 'kommune=0751');
      assert(await saved(page) === JSON.stringify({ param: 'kommune', code: '0751' }), 'saved ' + await saved(page));
      await press(page, menuSel(vp, 'live'), vp.touch);
      await waitHash(page, /^#\/live\?kommune=0751$/);
      await liveReady(page);
      await page.waitForSelector('#liveAreaChip:not([hidden])');
      const c = await chipState(page);
      assert(c.shown && c.label === 'Kommune: Aarhus', 'chip ' + JSON.stringify(c));
      assert(c.inside, 'the chip is outside the viewport');
      assert(c.over.length === 0, 'the chip covers ' + c.over.join(', '));
      assert(c.name === 'Clear the Danish area filter' && c.group === 'Danish area filter', 'names ' + c.name + ' / ' + c.group);
      if (vp.touch) assert(c.btnW >= 44 && c.btnH >= 44, 'clear button ' + c.btnW + 'x' + c.btnH);
      await shot(page, '2069-live-chip-' + vp.name.replace(/ .*/, ''));
    });

    await step(label + ': with a saved choice, the place link filters by 2765 and the menu brings the choice back', async () => {
      await tapPlace();
      assert(await saved(page) === JSON.stringify({ param: 'kommune', code: '0751' }), 'the link replaced the saved choice: ' + await saved(page));
      await press(page, menuSel(vp, 'live'), vp.touch);
      await waitHash(page, /^#\/live\?kommune=0751$/);
      await waitSelected(page, 'kommune=0751');
      await liveReady(page);
      await page.waitForSelector('#liveAreaChip:not([hidden])');
      assert((await chipState(page)).label === 'Kommune: Aarhus', 'chip label');
    });

    await step(label + ': the chip\'s clear clears and saves; focus goes to the controls', async () => {
      await press(page, '#liveAreaChipClear', vp.touch);
      await waitSelected(page, '');
      await page.waitForSelector('#liveAreaChip', { state: 'hidden' });
      assert(await saved(page) === null, 'saved ' + await saved(page));
      assert(await page.evaluate(() => location.hash) === '#/live', 'hash ' + await page.evaluate(() => location.hash));
      assert(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'liveControlsToggle', 'focus not on the controls toggle');
      await press(page, menuSel(vp, 'packets'), vp.touch);
      await waitSelected(page, '');
    });

    await step(label + ': fullscreen: the chip shows; after its clear focus is on the header bar', async () => {
      const f = await ctx.newPage();
      await f.goto(BASE + '/#/live?kommune=0751', { waitUntil: 'domcontentloaded' });
      await liveReady(f);
      await f.waitForSelector('#liveAreaChip:not([hidden])');
      await press(f, '#liveFullscreenToggle', vp.touch, 0);
      await f.waitForFunction(() => document.body.classList.contains('live-fullscreen'));
      const c = await chipState(f);
      assert(c.shown && c.inside && c.over.length === 0, 'chip in fullscreen ' + JSON.stringify(c));
      await press(f, '#liveAreaChipClear', vp.touch);
      await waitSelected(f, '');
      assert(await f.evaluate(() => document.activeElement && document.activeElement.id) === 'liveHeader', 'focus not on the header bar');
      await press(f, '#liveFullscreenToggle', vp.touch, 0); // out again (the mode is remembered)
      await f.waitForFunction(() => !document.body.classList.contains('live-fullscreen'));
      await f.close();
    });

    await step(label + ': kiosk shows no chip and saves nothing', async () => {
      const k = await ctx.newPage();
      await k.goto(BASE + '/#/live?kiosk=1&kommune=0751', { waitUntil: 'domcontentloaded' });
      await liveReady(k);
      await waitSelected(k, 'kommune=0751');
      assert(!(await chipState(k)).shown, 'a chip in kiosk');
      assert(await saved(k) === null, 'kiosk saved ' + await saved(k));
      await k.close();
    });

    // PR#2070 review F1/F2: the linked list, then a node from it.
    const LIST = /^#\/nodes\?postnr=2765$/;
    const rowSel = (pk) => '#nodesBody tr[data-key="' + pk + '"]';
    const openRow = async (pk) => {
      await page.waitForSelector(rowSel(pk));
      await press(page, rowSel(pk), vp.touch);
    };
    const backOnList = async (how) => {
      await waitHash(page, LIST).catch((e) => { throw new Error(how + ': ' + e.message); });
      await waitSelected(page, 'postnr=2765');
      await page.waitForSelector('#nodesDagiFilter .dagi-trigger', { state: 'visible' });
      const t = await page.evaluate(() => document.querySelector('#nodesDagiFilter .dagi-trigger-label').textContent);
      assert(t === 'Postnr: 2765 Smørum', how + ': trigger ' + t);
      await page.waitForSelector(rowSel(PK));
      assert(await saved(page) === null, how + ': saved ' + await saved(page));
    };
    const nodePage = new RegExp('^#/nodes/' + PK + '\\?postnr=2765$');

    if (vp.touch) {
      await step(label + ': a node from the linked list: its Back, Escape and "Back to Nodes" return to the list with 2765, unsaved', async () => {
        await tapPlace();
        await openRow(PK);
        await waitHash(page, new RegExp('^#/nodes/' + PK));
        await page.waitForSelector('#nodeBackBtn');
        const opened = await page.evaluate(() => location.hash);
        await press(page, '#nodeBackBtn', vp.touch);
        await backOnList('Back');
        await shot(page, '2069-phone-back-' + vp.name.replace(/ .*/, ''));
        assert(nodePage.test(opened), 'the node page opened as ' + opened);
        await openRow(PK);
        await waitHash(page, nodePage);
        await page.waitForSelector('#nodeBackBtn');
        await page.keyboard.press('Escape');
        await backOnList('Escape');
        await openRow(PK2);
        await waitHash(page, new RegExp('^#/nodes/' + PK2 + '\\?postnr=2765$'));
        await page.waitForSelector('.node-load-error-actions a.btn-primary');
        await press(page, '.node-load-error-actions a.btn-primary', vp.touch, 20); // the error card's link is 27 px tall (pre-existing)
        await backOnList('Back to Nodes');
        // A desktop pane link opened on a phone becomes the node page, area kept.
        await page.goto(BASE + '/#/nodes?postnr=2765&node=' + PK, { waitUntil: 'domcontentloaded' });
        await waitHash(page, nodePage);
        await page.waitForSelector('#nodeBackBtn');
        await page.waitForTimeout(700); // the boot theme refresh draws the page once more
        await press(page, '#nodeBackBtn', vp.touch);
        await backOnList('Back from a pane link');
      });
    } else {
      await step(label + ': closing the pane keeps 2765 in the URL, and a reload keeps it', async () => {
        await tapPlace();
        await openRow(PK);
        await waitHash(page, new RegExp('^#/nodes\\?postnr=2765&node=' + PK + '$'));
        await page.waitForSelector('#nodesRight .panel-close-btn');
        await page.keyboard.press('Escape');
        await page.waitForSelector('#nodesRight.empty');
        await backOnList('Escape');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await backOnList('reload after Escape');
        await openRow(PK);
        await page.waitForSelector('#nodesRight .panel-close-btn');
        await press(page, '#nodesRight .panel-close-btn', vp.touch);
        await page.waitForSelector('#nodesRight.empty');
        await backOnList('the pane\'s ✕');
      });

      await step(label + ': Details carries 2765 to the node page, and its Back returns to the linked list', async () => {
        await tapPlace();
        await openRow(PK);
        await page.waitForSelector('#nodesRight .node-detail-btn');
        await press(page, '#nodesRight .node-detail-btn', vp.touch);
        await page.waitForSelector('#nodeBackBtn');
        const opened = await page.evaluate(() => location.hash);
        await press(page, '#nodeBackBtn', vp.touch);
        await backOnList('Back from Details');
        assert(nodePage.test(opened), 'Details opened ' + opened);
      });

      await step(label + ': at 900 px the slide-over\'s close and its "Open full detail" keep 2765', async () => {
        await tapPlace();
        await page.setViewportSize({ width: 900, height: 800 });
        try {
          await openRow(PK);
          await page.waitForSelector('.slide-over-close', { state: 'visible' });
          await press(page, '.slide-over-close', vp.touch);
          await page.waitForSelector('.slide-over-close', { state: 'hidden' });
          await backOnList('slide-over close');
          await openRow(PK);
          const full = '.slide-over-content a.btn-primary[href^="#/nodes/"]';
          await page.waitForSelector(full, { state: 'visible' });
          await press(page, full, vp.touch);
          await page.waitForSelector('#nodeBackBtn');
          const opened = await page.evaluate(() => location.hash);
          await press(page, '#nodeBackBtn', vp.touch);
          await backOnList('Back from Open full detail');
          assert(nodePage.test(opened), '"Open full detail" opened ' + opened);
        } finally {
          await page.setViewportSize(vp.opts.viewport);
        }
      });
    }

    if (!vp.touch) {
      // Review F3: RF Health rebuilt its hash from scratch, so a range click
      // dropped the area while the page stayed filtered by it.
      await step(label + ': RF Health\'s range keeps 2765 in the URL; the Overview tab and a reload stay on 2765', async () => {
        await page.goto(BASE + '/#/analytics?tab=rf-health&postnr=2765', { waitUntil: 'domcontentloaded' });
        await waitSelected(page, 'postnr=2765');
        await page.waitForSelector('.rf-range-btn[data-range="3h"]');
        await press(page, '.rf-range-btn[data-range="3h"]', vp.touch);
        await page.waitForSelector('.rf-range-btn.active[data-range="3h"]');
        const h = await page.evaluate(() => location.hash);
        const q = new URLSearchParams(h.split('?')[1] || '');
        assert(q.get('postnr') === '2765' && q.get('range') === '3h' && q.get('tab') === 'rf-health', 'after the range: ' + h);
        await press(page, '.tab-btn[data-tab="overview"]', vp.touch);
        await waitHash(page, /^#\/analytics\?postnr=2765$/);
        await waitSelected(page, 'postnr=2765');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitSelected(page, 'postnr=2765');
        assert(await saved(page) === null, 'saved ' + await saved(page));
      });
    }

    await step(label + ': a node page opened from elsewhere goes back to plain #/nodes', async () => {
      await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodeBackBtn');
      await page.waitForTimeout(700); // the boot theme refresh draws the page once more
      await press(page, '#nodeBackBtn', vp.touch);
      await waitHash(page, /^#\/nodes$/);
      await waitSelected(page, '');
      assert(await saved(page) === null, 'saved ' + await saved(page));
    });

    await step(label + ': no page errors', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
