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
 *   7. kiosk: #/live?kiosk=1&kommune=0751 shows no chip and saves nothing.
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

  for (const vp of VIEWPORTS) {
    const label = vp.name;
    const ctx = await browser.newContext(vp.opts);
    await ctx.route((url) => detailRe.test(url.pathname + url.search), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.node = Object.assign({}, body.node, { place: SMORUM });
      await route.fulfill({ response: res, body: JSON.stringify(body), headers: Object.assign({}, res.headers(), { 'content-type': 'application/json' }) });
    });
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

    await step(label + ': no page errors', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
