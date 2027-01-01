#!/usr/bin/env node
/**
 * E2E (#226): the Hash Stats node table sorts by the clicked column, in both
 * directions, keeps the sort across a filter click and a reload, keeps the
 * filters across a header click, and deep-links it. Since #2052 the table is "Nodes by hash size" (?hssort=,
 * ?hsdir=); it replaced the multi-byte adopters table (?mbsort=, ?mbdir=)
 * this suite was written for.
 *
 * Before #226 each header read the cell to its left (the column map missed
 * Role), Last Seen compared "5m ago" text, the sort was ascending only, had
 * no indicator and was lost at the next filter click.
 *
 * The checks are on the table's own cells, every row ("Show all" open): each
 * column must be in order after its header is clicked. Last advert is
 * checked against the nodes' timestamps from /api/analytics/hash-sizes, not
 * against the "x ago" text.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-226-hash-stats-sort-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const COLS = ['name', 'role', 'hashSize', 'evidence', 'kommune', 'postnummer', 'adverts', 'lastAdvert'];
const TEXT_COLS = ['name', 'role', 'evidence', 'kommune'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hash = (page) => page.evaluate(() => location.hash);
// The hash keys as a sorted list, for checks where the key order follows the
// click order.
const hashKeys = async (page) => (await hash(page)).split('?')[1].split('&').sort().join('&');

async function coldLoad(page, path) {
  await page.goto('about:blank');
  await page.goto(BASE + '/' + path, { waitUntil: 'load' });
  await settle(page);
}

// The tab renders again on the first theme refresh.
async function settle(page) {
  await page.waitForFunction(() => window.__themeRefreshed, null, { timeout: 8000 }).catch(() => {});
  await page.waitForSelector('#hashNodesTable tbody tr', { timeout: 15000 });
}

// Opens "Show all" (every sort or filter folds the list again).
async function showAll(page) {
  const btn = page.locator('#hashNodesShowAll');
  if (await btn.isVisible() && (await btn.getAttribute('aria-expanded')) === 'false') {
    await btn.click();
    await page.waitForFunction(() => document.querySelector('#hashNodesShowAll').getAttribute('aria-expanded') === 'true');
  }
}

// The table as the visitor sees it: per header its sort key, aria-sort and
// text; per shown row its pubkey and cell texts (innerText: what is shown,
// without the line a phone shows under the name).
function readTable(page) {
  return page.evaluate(() => {
    const t = document.getElementById('hashNodesTable');
    if (!t) return null;
    const headers = Array.from(t.querySelectorAll('thead th')).map((th) => ({
      col: th.dataset.hashSort, ariaSort: th.getAttribute('aria-sort'), text: th.textContent.trim(),
    }));
    const rows = Array.from(t.querySelectorAll('tbody:not([hidden]) tr')).map((tr) => ({
      pubkey: decodeURIComponent((tr.dataset.value || '').replace('#/nodes/', '')),
      cells: Array.from(tr.children).map((td) => td.innerText.trim()),
    }));
    return { headers, rows };
  });
}

// The comparable value of a cell of a column (NaN when the cell shows no
// value); Last advert comes from the API timestamp of the row's node.
function cellValue(col, row, idx, lastAdvertByPk) {
  const text = row.cells[idx];
  switch (col) {
    case 'name': case 'role': return text.toLowerCase();
    case 'evidence': return { confirmed: 0, suspected: 1, unknown: 2 }[text.toLowerCase().split(' ').pop()];
    case 'kommune': return text === '—' ? NaN : text.toLowerCase();
    case 'hashSize': case 'postnummer': case 'adverts': return parseInt(text.replace(/[,.\s]/g, ''), 10);
    case 'lastAdvert': {
      const iso = lastAdvertByPk[row.pubkey];
      return iso ? Date.parse(iso) : NaN;
    }
  }
  throw new Error('column ' + col);
}

function assertOrdered(table, col, dir, lastAdvertByPk, collator) {
  const idx = table.headers.findIndex((h) => h.col === col);
  assert(idx >= 0, 'no header for ' + col);
  const missing = (v) => typeof v === 'number' && isNaN(v);
  const vals = table.rows.map((r) => cellValue(col, r, idx, lastAdvertByPk));
  const known = vals.filter((v) => !missing(v));
  // Rows without a value come last.
  assert(vals.slice(0, known.length).every((v) => !missing(v)), col + ': a missing value is not last');
  const cmp = (a, b) => (typeof a === 'string' ? collator.compare(a, b) : a - b);
  for (let i = 1; i < known.length; i++) {
    const c = cmp(known[i - 1], known[i]);
    assert(dir === 'asc' ? c <= 0 : c >= 0, col + ' ' + dir + ' out of order at row ' + i + ': ' + JSON.stringify(known.slice(Math.max(0, i - 2), i + 2)));
  }
  const marked = table.headers.filter((h) => h.ariaSort === 'ascending' || h.ariaSort === 'descending');
  assert(marked.length === 1 && marked[0].col === col, 'aria-sort on ' + JSON.stringify(marked.map((h) => h.col)));
  assert(marked[0].ariaSort === (dir === 'asc' ? 'ascending' : 'descending'), 'aria-sort ' + marked[0].ariaSort);
  assert(marked[0].text.indexOf(dir === 'asc' ? '↑' : '↓') >= 0, 'arrow missing: ' + marked[0].text);
}

async function clickHeader(page, col) {
  await page.click('#hashNodesTable thead th[data-hash-sort="' + col + '"]');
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
      console.error('test-issue-226-hash-stats-sort-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-226-hash-stats-sort-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, locale: 'en-US' });
  await ctx.addInitScript(() => {
    window.addEventListener('theme-refresh', () => { window.__themeRefreshed = true; }, { once: true });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('[pageerror]', e.message); });
  // The page's text order (analyticsCollator: the browser's languages, base sensitivity).
  const collator = new Intl.Collator('en-US', { sensitivity: 'base' });

  console.log('\n=== #226 Hash Stats node table sort E2E against ' + BASE + ' ===');

  const api = await (await page.request.get(BASE + '/api/analytics/hash-sizes')).json();
  const nodes = api.nodes || [];
  const lastAdvertByPk = Object.fromEntries(nodes.map((n) => [n.pubkey, n.lastAdvert]));
  const serverOrder = nodes.map((n) => n.pubkey);

  await step('precondition: the fixture has more than 10 nodes whose Last advert, names and adverts differ', async () => {
    assert(nodes.length > 10, nodes.length + ' nodes');
    assert(new Set(nodes.map((n) => n.lastAdvert)).size >= 3, 'Last advert values are all equal');
    assert(new Set(nodes.map((n) => n.name)).size >= 3, 'names are all equal');
    assert(new Set(nodes.map((n) => n.adverts)).size >= 3, 'adverts are all equal');
  });

  await step('a plain visit keeps the server order and marks no column', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes');
    await showAll(page);
    const t = await readTable(page);
    assert(JSON.stringify(t.rows.map((r) => r.pubkey)) === JSON.stringify(serverOrder), 'not the server order');
    assert(t.headers.every((h) => h.ariaSort === 'none'), 'unexpected active aria-sort: ' + JSON.stringify(t.headers));
    assert(await hash(page) === '#/analytics?tab=hashsizes', 'hash ' + await hash(page));
  });

  for (const col of COLS) {
    await step('clicking ' + col + ' uses its type default, then toggles; every row in order; the URL follows', async () => {
      await coldLoad(page, '#/analytics?tab=hashsizes');
      const first = TEXT_COLS.includes(col) ? 'asc' : 'desc';
      for (const dir of [first, first === 'asc' ? 'desc' : 'asc']) {
        await clickHeader(page, col);
        await showAll(page);
        const t = await readTable(page);
        assert(t.rows.length === nodes.length, t.rows.length + ' rows');
        assertOrdered(t, col, dir, lastAdvertByPk, collator);
        assert(await hash(page) === '#/analytics?tab=hashsizes&hssort=' + col + (dir === 'desc' ? '&hsdir=desc' : ''), 'hash ' + await hash(page));
      }
    });
  }

  await step('Last advert is not sorted by its "x ago" text', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes');
    await clickHeader(page, 'lastAdvert');
    await showAll(page);
    const t = await readTable(page);
    const idx = t.headers.findIndex((h) => h.col === 'lastAdvert');
    const texts = t.rows.map((r) => r.cells[idx]);
    const ts = t.rows.map((r) => Date.parse(lastAdvertByPk[r.pubkey]));
    assert(ts.every((v, i) => i === 0 || ts[i - 1] >= v), 'timestamps not descending');
    // The fixture spans more than one unit ("…m ago", "…h ago"), so text order would differ.
    const textSorted = texts.slice().sort();
    assert(JSON.stringify(textSorted) !== JSON.stringify(texts) || new Set(texts).size < 2, 'text order equals time order; the check proves nothing on this fixture');
  });

  await step('a filter click keeps the sort; All brings back every row in the same order', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes');
    await clickHeader(page, 'lastAdvert');
    await page.click('#hashNodeFilters [data-hash-filter="ev"][data-value="confirmed"]');
    await showAll(page);
    const t = await readTable(page);
    assert(t.rows.length > 0, 'no confirmed rows');
    assert(t.rows.length === nodes.filter((n) => n.evidence === 'confirmed').length, t.rows.length + ' confirmed rows');
    assertOrdered(t, 'lastAdvert', 'desc', lastAdvertByPk, collator);
    assert(await hashKeys(page) === 'ev=confirmed&hsdir=desc&hssort=lastAdvert&tab=hashsizes', 'hash ' + await hash(page));
    await page.click('#hashNodeFilters [data-hash-filter="ev"][data-value="all"]');
    await showAll(page);
    const all = await readTable(page);
    assert(all.rows.length === nodes.length, all.rows.length + ' rows under All');
    assertOrdered(all, 'lastAdvert', 'desc', lastAdvertByPk, collator);
    assert(await hashKeys(page) === 'hsdir=desc&hssort=lastAdvert&tab=hashsizes', 'hash ' + await hash(page));
  });

  await step('reload keeps the sort and the filter', async () => {
    await page.click('#hashNodeFilters [data-hash-filter="ev"][data-value="confirmed"]');
    await page.reload({ waitUntil: 'load' });
    await settle(page);
    await showAll(page);
    assertOrdered(await readTable(page), 'lastAdvert', 'desc', lastAdvertByPk, collator);
    const active = await page.evaluate(() => Array.from(document.querySelectorAll('#hashNodeFilters [data-hash-filter="ev"].active')).map((b) => b.dataset.value));
    assert(JSON.stringify(active) === '["confirmed"]', 'active filter ' + JSON.stringify(active));
  });

  // The other way round (on master the adopters table pinned it): a header
  // click re-sorts the rows that are listed, it does not list them all again
  // nor leave the URL saying one thing while the rows show another.
  await step('a header click keeps all three filters: the rows, the pressed buttons and the URL', async () => {
    const want = nodes.filter((n) => n.hashSize === 2 && n.role === 'repeater' && n.evidence === 'confirmed');
    assert(want.length > 10 && want.length < nodes.length, 'the fixture must give a filter result of 11 to ' + (nodes.length - 1) + ' rows, got ' + want.length);
    await coldLoad(page, '#/analytics?tab=hashsizes&hs=2&role=repeater&ev=confirmed');
    for (const [col, dir] of [['adverts', 'desc'], ['adverts', 'asc'], ['name', 'asc']]) {
      await clickHeader(page, col);
      await showAll(page);
      const t = await readTable(page);
      assert(t.rows.length === want.length, col + ' ' + dir + ': ' + t.rows.length + ' rows listed, ' + want.length + ' match the filters');
      assert(JSON.stringify(t.rows.map((r) => r.pubkey).sort()) === JSON.stringify(want.map((n) => n.pubkey).sort()), col + ' ' + dir + ': not the filtered nodes');
      assertOrdered(t, col, dir, lastAdvertByPk, collator);
      const pressed = await page.evaluate(() => Array.from(document.querySelectorAll('#hashNodeFilters [data-hash-filter].active')).map((b) => b.dataset.hashFilter + '=' + b.dataset.value).sort());
      assert(JSON.stringify(pressed) === '["ev=confirmed","hs=2","role=repeater"]', col + ' ' + dir + ': pressed ' + JSON.stringify(pressed));
      const keys = await hashKeys(page);
      assert(keys.split('&').includes('hs=2') && keys.split('&').includes('role=repeater') && keys.split('&').includes('ev=confirmed'), col + ' ' + dir + ': URL lost a filter: ' + await hash(page));
      assert(keys.split('&').includes('hssort=' + col), col + ' ' + dir + ': URL has no hssort=' + col + ': ' + await hash(page));
    }
  });

  await step('cold load of #/analytics?tab=hashsizes&hssort=name&hsdir=desc opens sorted, URL unchanged', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes&hssort=name&hsdir=desc');
    await showAll(page);
    assertOrdered(await readTable(page), 'name', 'desc', lastAdvertByPk, collator);
    assert(await hash(page) === '#/analytics?tab=hashsizes&hssort=name&hsdir=desc', 'hash ' + await hash(page));
  });

  await step('a hostile ?hssort= keeps the server order, canonical URL, no page error', async () => {
    const before = pageErrors.length;
    await coldLoad(page, '#/analytics?tab=hashsizes&hssort=' + encodeURIComponent('x"],[data-hash-sort="name') + '&hsdir=desc');
    await showAll(page);
    const t = await readTable(page);
    assert(JSON.stringify(t.rows.map((r) => r.pubkey)) === JSON.stringify(serverOrder), 'not the server order');
    assert(await hash(page) === '#/analytics?tab=hashsizes', 'hash not canonical: ' + await hash(page));
    assert(pageErrors.length === before, 'page errors: ' + pageErrors.slice(before).join(' | '));
  });

  await step('an old ?mbsort= link opens in the server order, canonical URL', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes&mbsort=packets&mbdir=desc');
    await showAll(page);
    const t = await readTable(page);
    assert(JSON.stringify(t.rows.map((r) => r.pubkey)) === JSON.stringify(serverOrder), 'not the server order');
    assert(await hash(page) === '#/analytics?tab=hashsizes', 'hash not canonical: ' + await hash(page));
  });

  await step('switching to another tab drops hssort= and hsdir=', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes&hssort=adverts&hsdir=desc');
    await page.click('#analyticsTabs [data-tab="topology"]');
    await page.waitForFunction(() => location.hash === '#/analytics?tab=topology', null, { timeout: 5000 })
      .catch(async () => { throw new Error('after the tab switch: ' + await hash(page)); });
  });

  if (process.env.SCREENSHOT) {
    await coldLoad(page, '#/analytics?tab=hashsizes&hssort=lastAdvert&hsdir=desc');
    const card = await page.$('#hashNodesSection');
    if (card) await card.screenshot({ path: process.env.SCREENSHOT });
  }

  await step('no page errors', async () => {
    assert(pageErrors.length === 0, pageErrors.join(' | '));
  });

  await browser.close();

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-226-hash-stats-sort-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-226-hash-stats-sort-e2e.js: PASS');
})();
