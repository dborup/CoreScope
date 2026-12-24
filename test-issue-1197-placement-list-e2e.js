/**
 * #1197 M2 — "Estimated from N neighbours" on the observer detail page, on
 * its own Go server through the #1055 harness (tests/e2e-1055-live.js): a
 * migrated copy of the fixture seeded with
 * test-fixtures/seed-1197-placement-list.sql (one observer placed at 8000
 * Aarhus C from three neighbours, the strongest with markup in its name).
 *
 *   1. API: the detail carries approxNeighbors (3, strongest first, weights
 *      summing to 100) and approxSpreadKm; the list does not.
 *   2. 1280x800 and 375x560 with touch, light and dark: the Position card
 *      holds a closed <details> whose summary is "Estimated from 3
 *      neighbours · spread X km"; a click (a real tap on the phone) opens
 *      it; one row per neighbour with its name linking to #/nodes/{pubkey}
 *      and "N packets heard · W% · X km from the marker" from the API; the
 *      note about the marker; the markup in a name stays text; on the phone
 *      the card stays inside the screen, no sideways scroll, tap targets of
 *      44 px; following a name opens that node. The page makes one detail
 *      request and no approx-neighbors or per-neighbour request.
 *   3. The deep link #/observers/{id}?section=obs-placement opens the list
 *      and scrolls it into view, and again after a reload (both sizes).
 *   4. A withheld list (approxNeighbors absent, the count kept): the card
 *      shows the count note only, no list.
 *   5. The URL follows the list (review N1): opening it sets
 *      ?section=obs-placement and closing drops it, with replaceState (no
 *      history entry), so the days selector's reload keeps it open or
 *      closed and does not scroll the page to it (both sizes). The deep
 *      link focuses the list (review N2).
 *   6. Privacy (plan §5): the seed's hidden-prefix neighbour and
 *      blacklisted neighbour, both stronger than two visible ones, never
 *      appear in any /api/* body or in the page, on the observers list, the
 *      detail with the list open and the strongest neighbour's node page.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1197-placement-list-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const APPROX = '1197c10000000000000000000000000000000000000000000000000000000001';
const STRONG = '1197b10000000000000000000000000000000000000000000000000000000001';
// The seed's two neighbours that must stay out (plan §5).
const HIDDEN = { key: '1197d10000000000000000000000000000000000000000000000000000000001', name: 'HIDE1197 Secret' };
const BANNED = { key: '1197d20000000000000000000000000000000000000000000000000000000002', name: 'E2E 1197 Banned' };
const SERVER_CONFIG = { hiddenNamePrefixes: ['HIDE1197'], nodeBlacklist: [BANNED.key] };
const SEED = 'test-fixtures/seed-1197-placement-list.sql';
const CARD = '[data-testid="obs-detail-position"]';
const LIST = CARD + ' details[data-testid="obs-placement"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  page._api = [];
  page.on('request', r => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/')) page._api.push(u.pathname + u.search); });
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1197-' + name + '.png') });
}

function summaryOf(d) {
  return 'Estimated from ' + d.approxNeighborCount + ' neighbours · spread ' + Number(d.approxSpreadKm).toFixed(1) + ' km';
}
function metaOf(n) {
  return n.count + (n.count === 1 ? ' packet heard' : ' packets heard') + ' · ' + n.weightPct + '% · ' + Number(n.distanceKm).toFixed(1) + ' km from the marker';
}

async function readList(page) {
  return page.$eval(LIST, d => ({
    open: d.open,
    summary: d.querySelector('summary').textContent,
    rows: [...d.querySelectorAll('.obs-placement-row')].map(r => ({
      href: r.querySelector('a').getAttribute('href'),
      name: r.querySelector('a').textContent,
      meta: r.querySelector('.obs-placement-meta').textContent,
      metaVisible: r.querySelector('.obs-placement-meta').checkVisibility(),
    })),
    note: (d.querySelector('.obs-placement-note') || {}).textContent || '',
  }));
}

async function inView(page, sel) {
  return page.$eval(sel, e => { const r = e.getBoundingClientRect(); return r.top >= -1 && r.top < innerHeight - 20; });
}

async function detail(page, base, detailApi, theme, phoneView) {
  const tag = (phoneView ? 'phone-' : 'desktop-') + theme;
  await page.goto(base + '/#/observers/' + APPROX);
  await page.waitForSelector(LIST, { timeout: 20000 });
  let l = await readList(page);
  assert.equal(l.open, false, 'closed by default');
  assert.equal(l.summary, summaryOf(detailApi));
  assert.equal(await page.$eval(LIST + ' .obs-placement-row a', a => a.checkVisibility()), false, 'rows hidden while closed');
  await page.$eval(CARD, c => c.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  await shot(page, 'closed-' + tag);
  if (phoneView) {
    const h = await page.$eval(LIST + ' summary', s => s.getBoundingClientRect().height);
    assert.ok(h >= 44, 'summary tap target ' + h);
    await tapWhenSettled(page, LIST + ' summary', { minHeight: 44 });
  } else {
    await page.click(LIST + ' summary');
  }
  await page.waitForFunction(sel => document.querySelector(sel).open, LIST, { timeout: 5000 });
  l = await readList(page);
  assert.equal(l.rows.length, detailApi.approxNeighbors.length);
  detailApi.approxNeighbors.forEach((n, i) => {
    assert.equal(l.rows[i].href, '#/nodes/' + n.pubkey, 'row ' + i + ' link');
    assert.equal(l.rows[i].name, n.name, 'row ' + i + ' name');
    assert.equal(l.rows[i].meta, metaOf(n), 'row ' + i + ' meta');
    assert.ok(l.rows[i].metaVisible, 'row ' + i + ' meta visible');
  });
  assert.ok(/postnummer/.test(l.note) && /not the raw estimate/.test(l.note), l.note);
  const xss = await page.evaluate(() => ({ ran: window.__xss1197 === 1, img: !!document.querySelector('#obsDetailContent img') }));
  assert.deepEqual(xss, { ran: false, img: false }, 'markup in a neighbour name');
  assert.ok(l.rows[0].name.includes('<img src=x'), 'name kept as text: ' + l.rows[0].name);
  if (phoneView) {
    const fit = await page.$eval(CARD, e => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, w: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth }; });
    assert.ok(fit.l >= -0.5 && fit.r <= fit.w + 0.5, 'card off screen: ' + JSON.stringify(fit));
    assert.ok(fit.sw - fit.w <= 1, 'sideways scroll: ' + JSON.stringify(fit));
    const hs = await page.$$eval(LIST + ' .obs-placement-row a', l => l.map(a => a.getBoundingClientRect().height));
    assert.ok(hs.every(h => h >= 44), 'name tap targets ' + hs);
  } else {
    const span = await page.$eval(CARD, c => ({ w: c.getBoundingClientRect().width, g: c.parentElement.getBoundingClientRect().width }));
    assert.ok(span.w >= span.g - 2, 'the open card spans the grid: ' + JSON.stringify(span));
  }
  await page.$eval(LIST, d => d.scrollIntoView({ block: 'center' }));
  await shot(page, 'open-' + tag);
  // One detail request; nothing per neighbour, no approx-neighbors call.
  const detailCalls = page._api.filter(u => u === '/api/observers/' + APPROX);
  assert.equal(detailCalls.length, 1, 'detail requests: ' + page._api.join(', '));
  assert.ok(!page._api.some(u => u.startsWith('/api/observers/approx-neighbors') || u.startsWith('/api/nodes/1197b')), 'extra requests: ' + page._api.join(', '));
  // Following a name opens that node.
  const link = LIST + ' .obs-placement-row a[href="#/nodes/' + STRONG + '"]';
  if (phoneView) {
    await page.$eval(link, a => a.scrollIntoView({ block: 'center' }));
    await tapWhenSettled(page, link, { minHeight: 44 });
  } else {
    await page.click(link);
  }
  await page.waitForFunction(pk => location.hash === '#/nodes/' + pk, STRONG, { timeout: 5000 });
  assert.deepEqual(page._errors, []);
}

async function deepLink(page, base, phoneView) {
  const tag = phoneView ? 'phone' : 'desktop';
  await page.goto(base + '/#/observers/' + APPROX + '?section=obs-placement');
  await page.waitForSelector(LIST, { timeout: 20000 });
  for (const pass of ['cold', 'reload']) {
    if (pass === 'reload') {
      await page.reload();
      await page.waitForSelector(LIST, { timeout: 20000 });
    }
    assert.equal(await page.$eval(LIST, d => d.open), true, pass + ': the deep link opens the list');
    await page.waitForFunction(sel => { const r = document.querySelector(sel).getBoundingClientRect(); return r.top >= -1 && r.top < innerHeight - 20; }, LIST, { timeout: 5000 });
    // Wait out the smooth scroll: scrollY unchanged for 400 ms.
    await page.waitForFunction(() => new Promise(r => { const y = scrollY; setTimeout(() => r(scrollY === y && y > 0 || innerHeight > 700), 400); }), null, { timeout: 8000 });
    assert.ok(await inView(page, LIST), pass + ': scrolled into view');
    // The scroll focuses the list (review N2): it needs its tabindex.
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'obs-placement', null, { timeout: 5000 })
      .catch(async () => { throw new Error(pass + ': focus is on ' + await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName))); });
    // The summary is not left under the sticky top bar.
    const hit = await page.$eval(LIST + ' summary', s => { const r = s.getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + 2); return { top: r.top, on: !!e && s.contains(e), at: e && (e.className || e.tagName) }; });
    assert.ok(hit.on, pass + ': the summary is under another element: ' + JSON.stringify(hit));
    // At 1280x800 the card is already on screen; on the phone it is below
    // the fold, so the page must have scrolled to it.
    if (phoneView) assert.ok(await page.evaluate(() => window.scrollY > 0), pass + ': the page scrolled');
    await shot(page, 'deeplink-' + pass + '-' + tag);
  }
  // A plain visit leaves it closed.
  await page.goto(base + '/#/observers/' + APPROX);
  await page.waitForSelector(LIST, { timeout: 20000 });
  assert.equal(await page.$eval(LIST, d => d.open), false, 'closed without the deep link');
  assert.deepEqual(page._errors, []);
}

async function withheld(page, base) {
  await page.route('**/api/observers/' + APPROX, async route => {
    const r = await route.fetch();
    const j = await r.json();
    delete j.approxNeighbors;
    delete j.approxSpreadKm;
    await route.fulfill({ response: r, json: j });
  });
  await page.goto(base + '/#/observers/' + APPROX + '?section=obs-placement');
  await page.waitForSelector(CARD + ' .obs-approx-note', { timeout: 20000 });
  assert.equal(await page.$eval(CARD + ' .obs-approx-note', e => e.textContent), 'Estimated from 3 neighbours (no GPS)');
  assert.equal(await page.$$eval(CARD + ' details, ' + CARD + ' .obs-placement-row', l => l.length), 0, 'a withheld list renders rows');
  assert.deepEqual(page._errors, []);
}

async function tapOrClick(page, sel, phoneView) {
  if (!phoneView) return page.click(sel);
  await page.$eval(sel, e => e.scrollIntoView({ block: 'center' }));
  await tapWhenSettled(page, sel, { minHeight: 44 });
}

// The days selector reloads the detail, which renders the card again.
async function daysReload(page, value) {
  const detailCalls = () => page._api.filter(u => u === '/api/observers/' + APPROX).length;
  const before = detailCalls();
  await page.$eval(LIST, d => { d.dataset.stale = '1'; });
  await page.selectOption('#obsDaysSelect', value);
  await page.waitForFunction(sel => { const d = document.querySelector(sel); return d && !d.dataset.stale; }, LIST, { timeout: 10000 });
  assert.equal(detailCalls(), before + 1, 'one detail request per reload');
}

async function followsToggle(page, base, phoneView) {
  const route = '#/observers/' + APPROX;
  const hash = () => page.evaluate(() => location.hash);
  const isOpen = () => page.$eval(LIST, d => d.open);
  // Opened by the reader: the URL takes the section, without a history entry.
  await page.goto(base + '/' + route);
  await page.waitForSelector(LIST, { timeout: 20000 });
  const entries = await page.evaluate(() => history.length);
  await tapOrClick(page, LIST + ' summary', phoneView);
  await page.waitForFunction(r => location.hash === r + '?section=obs-placement', route, { timeout: 5000 });
  // Back up to the selector; the reload keeps the list open and, the
  // section being the reader's own, does not scroll the page down to it.
  await page.evaluate(() => scrollTo(0, 0));
  await daysReload(page, '1');
  assert.equal(await isOpen(), true, 'opened, then the days changed: ' + await hash());
  await page.waitForTimeout(1200);
  assert.equal(await page.evaluate(() => scrollY), 0, 'the reload scrolled the page to the list');
  // Closed by the reader: the section goes, and the reload keeps it closed.
  await tapOrClick(page, LIST + ' summary', phoneView);
  await page.waitForFunction(r => location.hash === r, route, { timeout: 5000 });
  await daysReload(page, '7');
  assert.equal(await isOpen(), false, 'closed, then the days changed: ' + await hash());
  assert.equal(await page.evaluate(() => history.length), entries, 'the toggle added history entries');
  // Arrived through the deep link and closed: the section goes too.
  await page.goto(base + '/' + route + '?section=obs-placement');
  await page.waitForSelector(LIST + '[open]', { timeout: 20000 });
  await tapOrClick(page, LIST + ' summary', phoneView);
  await page.waitForFunction(r => location.hash === r, route, { timeout: 5000 });
  await daysReload(page, '1');
  assert.equal(await isOpen(), false, 'deep link closed, then the days changed: ' + await hash());
  assert.deepEqual(page._errors, []);
}

// Every /api/* body the page loads, and the page itself, for the two
// neighbours that must stay out. The configured prefix itself is served in
// /api/config/client, so the scan is for the full names and the keys.
async function privacy(page, base) {
  const bodies = [];
  page.on('response', r => {
    if (!new URL(r.url()).pathname.startsWith('/api/')) return;
    bodies.push(r.text().then(t => ({ url: r.url(), t }), () => ({ url: r.url(), t: '' })));
  });
  const needles = [HIDDEN.key, HIDDEN.key.slice(0, 8), HIDDEN.name, BANNED.key, BANNED.key.slice(0, 8), BANNED.name];
  const pageHits = async where => {
    const html = await page.evaluate(() => document.documentElement.outerHTML + '\n' + document.body.innerText);
    return needles.filter(n => html.includes(n)).map(n => where + ': ' + n);
  };
  const hits = [];
  await page.goto(base + '/#/observers');
  await page.waitForSelector('tr[data-id="' + APPROX + '"], [data-id="' + APPROX + '"]', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(800);
  hits.push(...await pageHits('observers list'));
  await page.goto(base + '/#/observers/' + APPROX + '?section=obs-placement');
  await page.waitForSelector(LIST + '[open]', { timeout: 20000 });
  await page.waitForTimeout(1500);
  const rows = await page.$$eval(LIST + ' .obs-placement-row a', l => l.map(a => a.textContent));
  assert.equal(rows.length, 3, 'visible neighbours only: ' + rows.join(' | '));
  hits.push(...await pageHits('observer detail'));
  await page.click(LIST + ' .obs-placement-row a[href="#/nodes/' + STRONG + '"]');
  await page.waitForFunction(pk => location.hash === '#/nodes/' + pk, STRONG, { timeout: 5000 });
  await page.waitForTimeout(2000);
  hits.push(...await pageHits('node page'));
  const all = await Promise.all(bodies);
  assert.ok(all.some(b => b.url.includes('/api/observers/' + APPROX)), 'the detail body was scanned');
  for (const b of all) for (const n of needles) if (b.t.includes(n)) hits.push(new URL(b.url).pathname + ': ' + n);
  assert.deepEqual(hits, [], 'hidden or blacklisted neighbour leaked');
  console.log('    scanned ' + all.length + ' /api/* bodies and 3 pages');
  assert.deepEqual(page._errors, []);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1197-'));
  console.log('\n=== #1197 M2 placement list E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED, SERVER_CONFIG);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const detailApi = await (await fetch(srv.base + '/api/observers/' + APPROX)).json();
    await step('API: the detail carries approxNeighbors and approxSpreadKm; the list does not', async () => {
      assert.equal(detailApi.positionSource, 'postnummer');
      assert.equal(detailApi.approxNeighborCount, 3);
      assert.equal(detailApi.approxNeighbors.length, 3);
      assert.deepEqual(detailApi.approxNeighbors.map(n => n.weightPct), [67, 25, 8]);
      assert.equal(detailApi.approxNeighbors[0].pubkey, STRONG);
      assert.ok(Number.isFinite(detailApi.approxSpreadKm) && detailApi.approxSpreadKm > 0, 'spread ' + detailApi.approxSpreadKm);
      const list = (await (await fetch(srv.base + '/api/observers')).json()).observers.find(o => o.id === APPROX);
      assert.ok(list && !('approxNeighbors' in list), 'the list carries no neighbours');
      const keys = detailApi.approxNeighbors.map(n => n.pubkey);
      assert.ok(!keys.includes(HIDDEN.key) && !keys.includes(BANNED.key), 'hidden or blacklisted neighbour served: ' + keys);
    });
    for (const theme of ['light', 'dark']) {
      for (const phoneView of [false, true]) {
        const size = phoneView ? '375x560 touch ' : '1280x800 ';
        const vp = phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 };
        await step(size + theme + ': closed list, open it, rows, links, note, no markup, one request', async () => {
          const page = await newPage(browser, theme, vp, phoneView);
          try { await detail(page, srv.base, detailApi, theme, phoneView); }
          finally { await page.context().close(); }
        });
      }
    }
    for (const phoneView of [false, true]) {
      await step((phoneView ? '375x560 touch' : '1280x800') + ': ?section=obs-placement opens and scrolls to the list, cold and on reload', async () => {
        const page = await newPage(browser, 'light', phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
        try { await deepLink(page, srv.base, phoneView); }
        finally { await page.context().close(); }
      });
    }
    for (const phoneView of [false, true]) {
      await step((phoneView ? '375x560 touch' : '1280x800') + ': the URL follows the list, and the days selector keeps it open or closed', async () => {
        const page = await newPage(browser, 'light', phoneView ? { width: 375, height: 560 } : { width: 1280, height: 800 }, phoneView);
        try { await followsToggle(page, srv.base, phoneView); }
        finally { await page.context().close(); }
      });
    }
    await step('privacy: the hidden-prefix and blacklisted neighbours are in no /api/* body and not on the page', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try { await privacy(page, srv.base); }
      finally { await page.context().close(); }
    });
    await step('a withheld list: the count note only, no rows', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 });
      try { await withheld(page, srv.base); }
      finally { await page.context().close(); }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
