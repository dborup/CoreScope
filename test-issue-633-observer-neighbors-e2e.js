/**
 * E2E (#633 M2): an observer's latest /neighbors report in the observer list
 * cell, the list's slide-over, the observer page's Direct Neighbors table and
 * the #/observers/{id}?section=neighbors deep link.
 *
 * The observer endpoints are answered by route interception: seeding
 * reports into the shared CI fixture would change other suites (#1205's
 * score treats a reporting observer differently). The list and detail rows
 * are the server's real answers with only the neighbour fields set; the
 * /neighbors answer is the M1 shape (snr, heardSecsAgo, totalNeighbors).
 * Server-side privacy is proven by the Go tests of M1 on a real seeded DB;
 * here the mocked answer leaves a hidden neighbour out, and the page must
 * not invent a row, a count or any trace of it.
 *
 * 1. 375x560 touch phone, cold start, real taps on uncovered targets:
 *    More -> Observers -> row -> slide-over "Neighbors <age> · 3 of 34
 *    listed" -> Open full detail -> SNR and Last heard shown, Packet
 *    Evidence and SNR trend behind "+2 hidden", the table fits its card at
 *    375x560 and 360x640, no page-wide horizontal scroll, neighbor links
 *    >= 24 px tall; ?section=neighbors brings the heading into view.
 * 2. 1280x800: the list cell "<age> · 3", the sort (time, ties by count;
 *    never-reporting lowest in both directions), a never-reporting
 *    observer's neutral dash, the table order/values, the heading summary,
 *    ?section=neighbors scroll + focus.
 * 3. Privacy (DOM): the hidden neighbour's name, key prefix and SNR appear
 *    nowhere, and the table holds exactly the served rows.
 * 4. #633 M3: the SNR-trend column comes from exactly one bulk
 *    /neighbors/metrics request per page view, never one per row.
 *
 * SCREENSHOT_DIR=<dir> also writes screenshots at both sizes in both themes.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-633-observer-neighbors-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failures++;
    console.log(`  ❌ ${name}: ${err.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'Assertion failed'); }

// Fixture observers (test-fixtures/e2e-fixture.db).
const A = 'D5EF2ED77CEABCB22082F8794D5F9D89F2257E70533863E924DEBE6EBDDA312A'; // report 3 h ago, 3 of 34
const B = '1E598D0F11783A33C04D701FF3151FD8D8C0A96686D88267DF70993F59EF760C'; // report 30 h ago, 1
const C = 'EE550DE547D7B94848A952C98F585881FCF946A128E72905E95517475F83CFB1'; // same report time as A, 7

const NOW = Date.now();
const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const T3H = iso(NOW - 3 * 3600e3);
const T30H = iso(NOW - 30 * 3600e3);
const REPORTS = {
  [A]: { last_neighbors_report_at: T3H, neighbors_count: 3, neighbors_total: 34 },
  [B]: { last_neighbors_report_at: T30H, neighbors_count: 1 },
  [C]: { last_neighbors_report_at: T3H, neighbors_count: 7 },
};

const pk = (c) => c.repeat(64);
const HIDDEN = { name: '\u{1F6AB} Secret Rptr', pubkey: 'aaaa' + '0'.repeat(56) + 'beef', snr: 12.25 };
const NEIGHBORS_A = {
  reportedAt: T3H,
  totalNeighbors: 34,
  // The server leaves HIDDEN out (M1); nothing below may bring it back.
  neighbors: [
    { pubkey: pk('3'), name: 'Harbor Rptr', role: 'repeater', scopes: null, status: 'send_failed', seenViaPackets: false, snr: null, heardSecsAgo: 600 },
    { pubkey: pk('2'), name: 'Valley Room', role: 'room', scopes: null, status: 'timeout', seenViaPackets: false, snr: -2.25, heardSecsAgo: null },
    { pubkey: pk('1'), name: 'Ridge Rptr', role: 'repeater', scopes: '#dk,#dk-kbh', status: 'responded', seenViaPackets: true, snr: 7.5, heardSecsAgo: 42 },
  ],
};

function patchRow(o) {
  delete o.last_neighbors_report_at; delete o.neighbors_count; delete o.neighbors_total;
  if (REPORTS[o.id]) Object.assign(o, REPORTS[o.id]);
  return o;
}

async function mockObserverApi(page) {
  page.__633requests = { bulk: 0, perLink: 0 };
  await page.route((url) => url.pathname.startsWith('/api/observers'), async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/observers') {
      const res = await route.fetch();
      const body = await res.json();
      (body.observers || []).forEach(patchRow);
      return route.fulfill({ response: res, json: body });
    }
    if (p === '/api/observers/' + A) {
      const res = await route.fetch();
      return route.fulfill({ response: res, json: patchRow(await res.json()) });
    }
    if (p === '/api/observers/' + A + '/neighbors') return route.fulfill({ json: NEIGHBORS_A });
    // #633 M3: the page's one bulk request for every row's SNR trend.
    if (/^\/api\/observers\/[^/]+\/neighbors\/metrics$/.test(p)) {
      page.__633requests.bulk++;
      return route.fulfill({ json: { series: NEIGHBORS_A.neighbors.map((n) => ({ pubkey: n.pubkey, points: seriesOf(n) })) } });
    }
    const m = p.match(/^\/api\/observers\/[^/]+\/neighbors\/([^/]+)\/metrics$/);
    if (m) {
      page.__633requests.perLink++;
      return route.fulfill({ json: { metrics: seriesOf(NEIGHBORS_A.neighbors.find((n) => n.pubkey === m[1]) || {}) } });
    }
    return route.continue();
  });
}

function seriesOf(n) {
  const v = n.snr == null ? 1 : n.snr;
  return [{ timestamp: T30H, snr: v - 1, heardSecsAgo: 90 }, { timestamp: T3H, snr: v, heardSecsAgo: 42 }];
}

async function newPage(browser, opts) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('    [pageerror] ' + e.message));
  await mockObserverApi(page);
  return page;
}

async function setTheme(page, scheme) {
  await page.addInitScript((s) => { try { localStorage.setItem('meshcore-theme', s); } catch (_) {} }, scheme);
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false });
}

// No trace of the hidden neighbour anywhere in the document (text or
// attributes), and the table has exactly the served rows.
async function assertNoHiddenTrace(page) {
  const r = await page.evaluate((h) => {
    const html = document.documentElement.outerHTML;
    const text = document.body.innerText;
    const region = document.getElementById('obsNeighborsRegion');
    return {
      name: html.includes('Secret Rptr') || text.includes('Secret Rptr'),
      key: html.toLowerCase().includes(h.pubkey.slice(0, 8)),
      snr: region ? /12\.(25|3) dB/.test(region.innerText) : false,
      rows: document.querySelectorAll('#obsNeighborsTable tbody tr').length,
    };
  }, HIDDEN);
  assert(!r.name, 'hidden neighbour name in the DOM');
  assert(!r.key, 'hidden neighbour key prefix in the DOM');
  assert(!r.snr, 'hidden neighbour SNR in the table');
  assert(r.rows === NEIGHBORS_A.neighbors.length, 'expected exactly ' + NEIGHBORS_A.neighbors.length + ' rows, got ' + r.rows);
}

// The Direct Neighbors table fits its card on a phone: its wrap does not
// scroll sideways (a page-wide scrollWidth check cannot see that), Neighbor,
// SNR, Last heard and Configured Scope are shown, Packet Evidence and the SNR
// trend are behind the pill, and the pill is inside the card.
async function assertTableFitsCard(page, size) {
  const r = await page.evaluate(() => {
    const t = document.getElementById('obsNeighborsTable');
    const wrap = t.closest('.table-fluid-wrap');
    const card = t.closest('.node-full-card').getBoundingClientRect();
    const pill = t.querySelector('.col-hidden-pill');
    const p = pill ? pill.getBoundingClientRect() : null;
    const shown = Array.from(t.querySelectorAll('thead th'))
      .filter((th) => getComputedStyle(th).display !== 'none')
      .map((th) => th.firstChild.textContent.trim());
    return {
      scrollW: wrap.scrollWidth, clientW: wrap.clientWidth, shown,
      pill: pill ? pill.textContent : null,
      pillInCard: !!p && p.left >= card.left && p.right <= card.right,
    };
  });
  assert(r.scrollW <= r.clientW, size + ': the table is wider than its card: ' + JSON.stringify(r));
  assert(r.shown.join('|') === 'Neighbor|SNR|Last heard|Configured Scope', size + ': shown columns: ' + JSON.stringify(r));
  assert(r.pill === '+2 hidden' && r.pillInCard, size + ': the "+2 hidden" pill must be inside the card: ' + JSON.stringify(r));
}

// The deep link focuses the heading, and once the smooth scroll has settled
// the heading is in view and not under the sticky top nav (wide screens).
// Checked after settling: mid-scroll the heading passes through the band.
async function headingInView(page, vh) {
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'obsNeighborsHeading', null, { timeout: 8000 });
  let last = null;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(150);
    const y = await page.evaluate(() => window.scrollY);
    if (y === last) break;
    last = y;
  }
  const r = await page.evaluate(() => {
    const el = document.getElementById('obsNeighborsHeading');
    const nav = document.querySelector('.top-nav');
    const navBottom = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().bottom : 0;
    return { top: el.getBoundingClientRect().top, navBottom };
  });
  assert(r.top >= r.navBottom - 1 && r.top < vh - 40, 'heading not in view below the nav: ' + JSON.stringify(r));
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #633 M2 — observer neighbours UI (E2E) ===');

  const phoneOpts = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
  for (const scheme of SHOTS ? ['light', 'dark'] : ['light']) {
    await test('375x560 phone, cold start, ' + scheme + ', real taps: slide-over Neighbors row -> full page SNR / Last heard', async () => {
      const page = await newPage(browser, Object.assign({ colorScheme: scheme }, phoneOpts));
      await setTheme(page, scheme);
      await page.goto(BASE + '/?r=' + Date.now(), { waitUntil: 'domcontentloaded' });
      // A real tap on what a reader would tap. The target is centred first:
      // scrollIntoViewIfNeeded leaves a row that is "in view" under the
      // fixed bottom nav, and the tap then lands on a nav tab (#1212 review
      // F1). elementFromPoint proves nothing covers the tap point. The home
      // chooser re-renders itself on the load-time theme-refresh, so a
      // target that was replaced under us is looked up again.
      const tap = async (sel) => {
        const el = page.locator(sel).first();
        let r;
        for (let i = 0; ; i++) {
          await el.waitFor({ state: 'visible', timeout: 15000 });
          r = await el.evaluate((e) => {
            e.scrollIntoView({ block: 'center', inline: 'nearest' });
            const q = e.getBoundingClientRect();
            const x = q.left + Math.min(q.width / 2, 60), y = q.top + q.height / 2;
            const t = document.elementFromPoint(x, y);
            return {
              replaced: !e.isConnected || !q.width, x, y, left: q.left, top: q.top, right: q.right, bottom: q.bottom,
              hit: t === e || e.contains(t) ? '' : (t ? t.tagName + '.' + String(t.className) : 'nothing'),
            };
          });
          if (!r.replaced) break;
          assert(i < 10, sel + ' keeps being replaced');
          await page.waitForTimeout(100);
        }
        assert(r.left >= 0 && r.right <= 375 + 1 && r.top >= 0 && r.bottom <= 560 + 1, sel + ' off screen ' + JSON.stringify(r));
        assert(!r.hit, sel + ' is covered at the tap point by ' + r.hit);
        await page.touchscreen.tap(r.x, r.y);
      };
      if (await page.locator('#chooseExp').isVisible().catch(() => false)) await tap('#chooseExp');
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="observers"]');
      await tap('#obsTable tr[data-observer-id="' + A + '"] td');
      const dd = await page.waitForSelector('[data-testid="obs-slide-neighbors"]', { state: 'visible', timeout: 8000 });
      const ddText = (await dd.innerText()).trim();
      assert(/^3h ago · 3 of 34 listed$/.test(ddText), 'slide-over Neighbors row: ' + JSON.stringify(ddText));
      assert(!(await dd.$('use[href*="ph-warning"]')), 'no warning icon in the slide-over row');
      await page.waitForTimeout(400); // the slide-over's open transition
      await shot(page, '633-375-slideover-' + scheme);

      await tap('.slide-over a.btn-primary, a.btn-primary[href^="#/observers/"]');
      await page.waitForSelector('#obsNeighborsTable tbody tr', { timeout: 15000 });
      await page.waitForTimeout(400); // TableResponsive fit
      const r = await page.evaluate(() => {
        const t = document.getElementById('obsNeighborsTable');
        const ths = Array.from(t.querySelectorAll('thead th'));
        const th = (re) => ths.find((x) => re.test(x.firstChild ? x.firstChild.textContent.trim() : ''));
        const vis = (el) => !!el && !el.classList.contains('col-hidden') && getComputedStyle(el).display !== 'none';
        const links = Array.from(t.querySelectorAll('a.obs-dn-link')).map((a) => a.getBoundingClientRect().height);
        return {
          snr: vis(th(/^SNR$/)), heard: vis(th(/^Last heard$/)), trend: vis(th(/SNR Trend/)),
          pill: !!t.querySelector('.col-hidden-pill'),
          scrollW: document.scrollingElement.scrollWidth,
          links,
          summary: document.getElementById('obsNeighborsSummary').textContent,
        };
      });
      assert(r.snr && r.heard, 'SNR and Last heard must be visible on a phone: ' + JSON.stringify(r));
      assert(!r.trend && r.pill, 'SNR trend must be behind "+N hidden": ' + JSON.stringify(r));
      assert(r.scrollW <= 375, 'page scrolls sideways: scrollWidth ' + r.scrollW);
      // #1212 review F3: the table fits its card (no clipped column, no
      // side-scroll inside the card) and the pill is inside the card.
      await assertTableFitsCard(page, '375x560');
      await page.setViewportSize({ width: 360, height: 640 });
      await page.waitForTimeout(400); // TableResponsive re-applies on resize
      await assertTableFitsCard(page, '360x640');
      await page.setViewportSize({ width: 375, height: 560 });
      await page.waitForTimeout(400);
      assert(r.links.length === 3 && r.links.every((h) => h >= 24), 'neighbour links must be >= 24 px tall: ' + JSON.stringify(r.links));
      assert(r.summary === '3 of 34 listed · report 3h ago', 'heading summary: ' + JSON.stringify(r.summary));
      await assertNoHiddenTrace(page);
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot(page, '633-375-detail-' + scheme);

      // The deep link brings the heading into view and focuses it.
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A + '?section=neighbors', { waitUntil: 'domcontentloaded' });
      await headingInView(page, 560);
      await page.waitForTimeout(600); // the smooth scroll settles
      await shot(page, '633-375-section-' + scheme);
      await page.context().close();
    });
  }

  for (const scheme of SHOTS ? ['light', 'dark'] : ['light']) {
    await test('1280x800, ' + scheme + ': list cell, sort (ties by count), never = neutral dash', async () => {
      const page = await newPage(browser, { viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      await setTheme(page, scheme);
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#obsTable tr[data-observer-id="' + A + '"]', { timeout: 15000 });
      const cell = (id) => page.$eval('#obsTable tr[data-observer-id="' + id + '"] [data-testid="obs-cell-neighbors-report"]', (td) => ({
        text: td.textContent.trim(), title: (td.querySelector('span') || {}).title || '', warn: !!td.querySelector('use[href*="ph-warning"]'),
        hidden: td.classList.contains('col-hidden'),
      }));
      const a = await cell(A);
      assert(a.text === '3h ago · 3', 'cell A: ' + JSON.stringify(a));
      assert(/3 neighbors listed of 34 reported/.test(a.title), 'cell A title: ' + a.title);
      assert(!a.warn, 'no warning icon');
      const never = await page.$$eval('#obsTable tbody tr', (rows, ids) => rows
        .filter((tr) => !ids.includes(tr.getAttribute('data-observer-id')))
        .map((tr) => { const td = tr.querySelector('[data-testid="obs-cell-neighbors-report"]'); return { text: td.textContent.trim(), warn: !!td.querySelector('use[href*="ph-warning"]') }; }), [A, B, C]);
      assert(never.length > 0, 'expected never-reporting observers');
      assert(never.every((n) => n.text === '—' && !n.warn), 'never-reporting cells: ' + JSON.stringify(never.slice(0, 3)));
      if (a.hidden) {
        // The column is reachable via "+N hidden".
        await page.click('#obsTable .col-hidden-pill');
        assert(!(await cell(A)).hidden, 'the pill must reveal the Neighbors column');
      }
      await shot(page, '633-1280-list-' + scheme);

      // #1212 review F2: sorting by time is unchanged and ties break by
      // count. A never-reporting observer sorts lowest, as it did before
      // (Number('') = 0): the first click (desc) puts the newest report on
      // top and the never-reporting rows at the bottom; asc reverses it.
      const order = () => page.$$eval('#obsTable tbody tr', (rows) => rows.map((tr) => tr.getAttribute('data-observer-id')));
      const th = '#obsTable th[data-sort-key="neighbors_report"]';
      await page.click(th);
      const desc = { dir: await page.getAttribute(th, 'aria-sort'), ids: await order() };
      await page.click(th);
      const asc = { dir: await page.getAttribute(th, 'aria-sort'), ids: await order() };
      const brief = (o) => ({ dir: o.dir, ids: o.ids.map((id) => ({ [A]: 'A', [B]: 'B', [C]: 'C' })[id] || '-') });
      assert(desc.dir === 'descending' && desc.ids.slice(0, 3).join(',') === [C, A, B].join(','),
        'first click: newest report on top, ties by count, never-reporting below: ' + JSON.stringify(brief(desc)));
      assert(asc.dir === 'ascending' && asc.ids.slice(-3).join(',') === [B, A, C].join(','),
        'second click: never-reporting on top, newest report last: ' + JSON.stringify(brief(asc)));
      await page.context().close();
    });

    await test('1280x800, ' + scheme + ': Direct Neighbors table, summary, ?section=neighbors, no hidden trace', async () => {
      const page = await newPage(browser, { viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      await setTheme(page, scheme);
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + A + '?section=neighbors', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#obsNeighborsTable tbody tr', { timeout: 15000 });
      await headingInView(page, 800);
      const rows = await page.$$eval('#obsNeighborsTable tbody tr', (trs) => trs.map((tr) => ({
        name: tr.cells[0].textContent.trim(),
        snr: tr.querySelector('[data-testid="obs-dn-snr"]').textContent.trim(),
        heard: tr.querySelector('[data-testid="obs-dn-heard"]').textContent.trim(),
        scope: tr.cells[3].textContent.trim(),
      })));
      assert(rows.map((r) => r.name).join('|') === 'Ridge Rptr|Valley Room|Harbor Rptr', 'SNR order, null last: ' + JSON.stringify(rows));
      assert(rows[0].snr === '7.5 dB' && rows[1].snr === '-2.3 dB' && rows[2].snr === '—', 'SNR cells: ' + JSON.stringify(rows));
      assert(/^\d+h ago$/.test(rows[0].heard), 'heard time: ' + rows[0].heard);
      assert(rows[1].heard === 'unknown', 'null heard must read "unknown": ' + rows[1].heard);
      assert(rows[2].scope === 'query not sent', 'send_failed text: ' + rows[2].scope);
      assert(rows[1].scope === 'no reply', 'timeout text: ' + rows[1].scope);
      const summary = await page.textContent('#obsNeighborsSummary');
      assert(summary === '3 of 34 listed · report 3h ago', 'heading summary: ' + JSON.stringify(summary));
      // #633 M3: every SNR-trend cell filled from ONE bulk request, none
      // per row (it was 1 + N requests before).
      await page.waitForFunction(() => document.querySelectorAll('#obsNeighborsTable .obs-dn-spark').length === 0, null, { timeout: 8000 });
      const sparks = await page.$$eval('#obsNeighborsTable tbody tr', (trs) => trs.map((tr) => !!tr.cells[5].querySelector('svg')));
      assert(sparks.every(Boolean), 'every row has a sparkline: ' + JSON.stringify(sparks));
      await page.waitForTimeout(500);
      assert(page.__633requests.bulk === 1 && page.__633requests.perLink === 0,
        'expected exactly one bulk /neighbors/metrics request and no per-link ones: ' + JSON.stringify(page.__633requests));
      await assertNoHiddenTrace(page);
      await page.waitForTimeout(600);
      await shot(page, '633-1280-detail-' + scheme);

      // Without ?section= the page neither scrolls nor focuses the heading.
      await page.goto(BASE + '/?r=' + Date.now() + '#/observers/' + B, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#obsNeighborsHeading', { timeout: 15000 });
      await page.waitForTimeout(1000);
      const plain = await page.evaluate(() => ({ y: window.scrollY, focused: document.activeElement && document.activeElement.id }));
      assert(plain.y === 0 && plain.focused !== 'obsNeighborsHeading', 'no section, no scroll: ' + JSON.stringify(plain));
      await page.context().close();
    });
  }

  await browser.close();
  console.log(failures ? `\n${failures} failed\n` : '\nall passed\n');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
