#!/usr/bin/env node
/**
 * E2E (#205): the Scopes tab's sub-tab and window, and the Wardriving tab's
 * window, are deep-linked as ?sub=, ?swin= and ?wdwin= next to ?tab=.
 *
 * - #/analytics?tab=scopes&sub=hopdepth opens Hop Depth on a cold load and
 *   when navigated to from another page;
 * - clicks write the URL, reload and back/forward restore the view;
 * - a URL value wins over the sessionStorage one;
 * - a hostile ?sub= falls back to Overview without a page error;
 * - the default view keeps the URL it had before (#/analytics?tab=scopes),
 *   and switching to another tab drops the keys;
 * - Back/Forward to an entry in its default view shows that view (#208);
 * - Hash Stats' multi-byte evidence filter is deep-linked as ?ev= (#208; the
 *   adopters list's ?mbf= until #2052, whose old links open canonicalized).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-205-analytics-subtab-deeplinks-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SUBS = ['overview', 'hopdepth', 'regions', 'hygiene'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hash = (page) => page.evaluate(() => location.hash);

// The active sub-tab button(s), the visible panel(s) and the active window
// button(s) of the visible panel, as the visitor sees them.
function scopesView(page) {
  return page.evaluate((subs) => {
    const active = Array.from(document.querySelectorAll('#scopesSubtabs [data-subtab].active')).map((b) => b.dataset.subtab);
    const visible = subs.filter((k) => {
      const p = document.getElementById('scopes-panel-' + k);
      return p && p.style.display !== 'none' && p.offsetParent !== null;
    });
    const win = Array.from(document.querySelectorAll('[id^="scopes-panel-"] [data-win].active'))
      .filter((b) => b.offsetParent !== null).map((b) => b.dataset.win);
    return { active, visible, win };
  }, SUBS);
}

async function waitScopes(page, sub) {
  await page.waitForSelector('#scopesSubtabs [data-subtab].active', { timeout: 15000 });
  try {
    await page.waitForFunction((s) => {
      const b = document.querySelector('#scopesSubtabs [data-subtab].active');
      return b && b.dataset.subtab === s;
    }, sub, { timeout: 8000 });
  } catch (_) {
    throw new Error('sub-tab ' + sub + ' not active; view ' + JSON.stringify(await scopesView(page)) + ', hash ' + await hash(page));
  }
}

async function expectScopes(page, sub, win) {
  await waitScopes(page, sub);
  // The window buttons render with the panel's data, after the sub-tab.
  if (win) {
    await page.waitForFunction((w) => {
      const a = Array.from(document.querySelectorAll('[id^="scopes-panel-"] [data-win].active')).filter((b) => b.offsetParent !== null);
      return a.length === 1 && a[0].dataset.win === w;
    }, win, { timeout: 8000 }).catch(() => {});
  }
  const v = await scopesView(page);
  assert(JSON.stringify(v.active) === JSON.stringify([sub]), 'active sub-tab ' + JSON.stringify(v.active));
  assert(JSON.stringify(v.visible) === JSON.stringify([sub]), 'visible panel ' + JSON.stringify(v.visible));
  if (win) assert(JSON.stringify(v.win) === JSON.stringify([win]), 'active window ' + JSON.stringify(v.win));
}

// A full page load, then the one theme-refresh it fires (app.js), so the
// test does not race the re-render.
async function coldLoad(page, path) {
  await page.goto('about:blank');
  await page.goto(BASE + '/' + path, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__themeRefreshed, null, { timeout: 8000 }).catch(() => {});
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
      console.error('test-issue-205-analytics-subtab-deeplinks-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-205-analytics-subtab-deeplinks-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  await ctx.addInitScript(() => {
    window.addEventListener('theme-refresh', () => { window.__themeRefreshed = true; }, { once: true });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('[pageerror]', e.message); });

  console.log('\n=== #205 analytics sub-tab deep links E2E against ' + BASE + ' ===');

  await step('cold load #/analytics?tab=scopes&sub=hopdepth opens Hop Depth, URL unchanged', async () => {
    await coldLoad(page, '#/analytics?tab=scopes&sub=hopdepth');
    await expectScopes(page, 'hopdepth', '24h');
    assert(await hash(page) === '#/analytics?tab=scopes&sub=hopdepth', 'hash ' + await hash(page));
  });

  await step('clicking sub-tabs and a window writes sub= and swin=', async () => {
    await page.click('#scopesSubtabs [data-subtab="regions"]');
    await expectScopes(page, 'regions');
    assert(await hash(page) === '#/analytics?tab=scopes&sub=regions', 'after Regions: ' + await hash(page));
    await page.click('#scopesSubtabs [data-subtab="hopdepth"]');
    const req = page.waitForRequest((r) => r.url().includes('/api/scope-stats?window=7d'), { timeout: 8000 });
    await page.click('#scopes-panel-hopdepth [data-win="7d"]');
    await req;
    await expectScopes(page, 'hopdepth', '7d');
    assert(await hash(page) === '#/analytics?tab=scopes&sub=hopdepth&swin=7d', 'after 7d: ' + await hash(page));
  });

  await step('reload keeps Hop Depth and 7d', async () => {
    const req = page.waitForRequest((r) => r.url().includes('/api/scope-stats?window=7d'), { timeout: 15000 });
    await page.reload({ waitUntil: 'load' });
    await req;
    await expectScopes(page, 'hopdepth', '7d');
    assert(await hash(page) === '#/analytics?tab=scopes&sub=hopdepth&swin=7d', 'hash ' + await hash(page));
  });

  await step('back and forward across another page restore the view', async () => {
    await page.evaluate(() => { location.hash = '#/nodes'; });
    await page.waitForFunction(() => location.hash === '#/nodes' && !document.getElementById('scopesSubtabs'));
    await page.goBack();
    await expectScopes(page, 'hopdepth', '7d');
    assert(await hash(page) === '#/analytics?tab=scopes&sub=hopdepth&swin=7d', 'after back: ' + await hash(page));
    await page.goForward();
    await page.waitForFunction(() => location.hash === '#/nodes' && !document.getElementById('scopesSubtabs'));
    await page.goBack();
    await expectScopes(page, 'hopdepth', '7d');
  });

  await step('navigating from another page to ?sub=regions: the URL wins over sessionStorage (hopdepth)', async () => {
    assert(await page.evaluate(() => sessionStorage.getItem('scopes_subtab')) === 'hopdepth', 'precondition: stored sub-tab');
    await page.evaluate(() => { location.hash = '#/nodes'; });
    await page.waitForFunction(() => !document.getElementById('scopesSubtabs'));
    await page.evaluate(() => { location.hash = '#/analytics?tab=scopes&sub=regions'; });
    await expectScopes(page, 'regions');
    assert(await page.evaluate(() => sessionStorage.getItem('scopes_subtab')) === 'regions', 'stored sub-tab not updated');
    // The stored window (7d) still applies without swin= and is written back.
    await page.waitForFunction(() => location.hash === '#/analytics?tab=scopes&sub=regions&swin=7d');
  });

  await step('switching to another tab drops sub= and swin=; the Scopes tab brings them back', async () => {
    await page.click('#analyticsTabs [data-tab="topology"]');
    await page.waitForFunction(() => location.hash === '#/analytics?tab=topology');
    await page.click('#analyticsTabs [data-tab="scopes"]');
    await expectScopes(page, 'regions');
    assert(await hash(page) === '#/analytics?tab=scopes&sub=regions&swin=7d', 'hash ' + await hash(page));
  });

  await step('a hostile ?sub= falls back to Overview without a page error', async () => {
    const before = pageErrors.length;
    await page.evaluate(() => { location.hash = '#/nodes'; });
    await page.waitForFunction(() => !document.getElementById('scopesSubtabs'));
    await page.evaluate(() => { location.hash = '#/analytics?tab=scopes&sub=' + encodeURIComponent('x"],[data-subtab="hygiene') + '&swin=24h'; });
    await expectScopes(page, 'overview', '24h');
    assert(await hash(page) === '#/analytics?tab=scopes', 'hash not canonical: ' + await hash(page));
    assert(pageErrors.length === before, 'page errors: ' + pageErrors.slice(before).join(' | '));
  });

  await step('default view keeps today\'s URL (fresh context, Scopes clicked from Overview)', async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    const p2 = await ctx2.newPage();
    try {
      await p2.goto(BASE + '/#/analytics', { waitUntil: 'load' });
      await p2.click('#analyticsTabs [data-tab="scopes"]');
      await expectScopes(p2, 'overview', '24h');
      await p2.waitForTimeout(500);
      assert(await hash(p2) === '#/analytics?tab=scopes', 'hash ' + await hash(p2));
    } finally {
      await ctx2.close();
    }
  });

  await step('cold load #/analytics?tab=wardriving&wdwin=7d selects 7d; clicking 1h writes wdwin=1h', async () => {
    const req = page.waitForRequest((r) => /\/api\/analytics\/wardriving\?.*window=7d/.test(r.url()), { timeout: 15000 });
    await coldLoad(page, '#/analytics?tab=wardriving&wdwin=7d');
    await req;
    await page.waitForSelector('[data-wdwin="7d"].active');
    assert(await hash(page) === '#/analytics?tab=wardriving&wdwin=7d', 'hash ' + await hash(page));
    await page.click('[data-wdwin="1h"]');
    await page.waitForSelector('[data-wdwin="1h"].active');
    assert(await hash(page) === '#/analytics?tab=wardriving&wdwin=1h', 'after 1h: ' + await hash(page));
  });

  // #208 item 5: Back/Forward to an entry whose view was the default (no
  // key in its URL) shows that default, not the value a later entry stored.
  await step('Back to a default-view Scopes entry shows Overview, Forward the later Regions', async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    await ctx2.addInitScript(() => {
      window.addEventListener('theme-refresh', () => { window.__themeRefreshed = true; }, { once: true });
    });
    const p2 = await ctx2.newPage();
    p2.on('pageerror', (e) => { pageErrors.push(e.message); console.error('[pageerror]', e.message); });
    try {
      await p2.goto(BASE + '/#/analytics?tab=scopes', { waitUntil: 'load' });
      await p2.waitForFunction(() => window.__themeRefreshed, null, { timeout: 8000 }).catch(() => {});
      await expectScopes(p2, 'overview', '24h');
      await p2.evaluate(() => { location.hash = '#/analytics?tab=scopes&sub=regions&swin=7d'; });
      await expectScopes(p2, 'regions');
      assert(await p2.evaluate(() => sessionStorage.getItem('scopes_subtab')) === 'regions', 'precondition: Regions stored');
      await p2.goBack();
      await p2.waitForFunction(() => location.hash.indexOf('sub=regions') < 0, null, { timeout: 5000 }).catch(() => {});
      await expectScopes(p2, 'overview', '24h');
      assert(await hash(p2) === '#/analytics?tab=scopes', 'after Back: ' + await hash(p2));
      await p2.goForward();
      await expectScopes(p2, 'regions');   // Regions has no window buttons
      assert(await hash(p2) === '#/analytics?tab=scopes&sub=regions&swin=7d', 'after Forward: ' + await hash(p2));
      // A new entry without sub= still opens the stored sub-tab.
      await p2.evaluate(() => { location.hash = '#/nodes'; });
      await p2.waitForFunction(() => !document.getElementById('scopesSubtabs'));
      await p2.evaluate(() => { location.hash = '#/analytics?tab=scopes'; });
      await expectScopes(p2, 'regions');
    } finally {
      await ctx2.close();
    }
  });

  await step('Back to a default-view Wardriving entry shows 24h', async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    const p2 = await ctx2.newPage();
    try {
      await p2.goto(BASE + '/#/analytics?tab=wardriving', { waitUntil: 'load' });
      await p2.waitForSelector('[data-wdwin="24h"].active');
      await p2.evaluate(() => { location.hash = '#/analytics?tab=wardriving&wdwin=1h'; });
      await p2.waitForSelector('[data-wdwin="1h"].active');
      await p2.goBack();
      await p2.waitForSelector('[data-wdwin="24h"].active', { timeout: 8000 })
        .catch(async () => { throw new Error('24h not active after Back; hash ' + await hash(p2)); });
      assert(await hash(p2) === '#/analytics?tab=wardriving', 'after Back: ' + await hash(p2));
    } finally {
      await ctx2.close();
    }
  });

  // #208 item 6: Hash Stats' multi-byte evidence filter, deep-linked. #2052
  // moved it from the adopters list (mbf=) to Nodes by hash size (ev=).
  const EV = '#hashNodeFilters [data-hash-filter="ev"]';
  const evActive = (p) => p.evaluate((sel) => Array.from(document.querySelectorAll(sel + '.active')).map((b) => b.dataset.value), EV);
  async function expectEv(p, f) {
    try {
      await p.waitForFunction(([sel, want]) => {
        const a = Array.from(document.querySelectorAll(sel + '.active'));
        return a.length === 1 && a[0].dataset.value === want && a[0].getAttribute('aria-pressed') === 'true';
      }, [EV, f], { timeout: 15000 });
    } catch (_) {
      throw new Error('filter ' + f + ' not active; active ' + JSON.stringify(await evActive(p)) + ', hash ' + await hash(p));
    }
  }
  async function clickEv(p, f) {
    await p.click(EV + '[data-value="' + f + '"]');
    await expectEv(p, f);
  }

  await step('cold load #/analytics?tab=hashsizes&ev=confirmed selects Confirmed, URL unchanged', async () => {
    await coldLoad(page, '#/analytics?tab=hashsizes&ev=confirmed');
    await expectEv(page, 'confirmed');
    assert(await page.locator('#hashNodesTable tbody tr').count() > 0, 'no confirmed nodes in the table (fixture?)');
    assert(await hash(page) === '#/analytics?tab=hashsizes&ev=confirmed', 'hash ' + await hash(page));
  });

  await step('clicking a filter writes ev=, reload keeps it, All drops it', async () => {
    await clickEv(page, 'unknown');
    await page.waitForFunction(() => location.hash === '#/analytics?tab=hashsizes&ev=unknown', null, { timeout: 5000 })
      .catch(async () => { throw new Error('after Unknown: ' + await hash(page)); });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__themeRefreshed, null, { timeout: 8000 }).catch(() => {});
    await expectEv(page, 'unknown');
    await clickEv(page, 'all');
    await page.waitForFunction(() => location.hash === '#/analytics?tab=hashsizes', null, { timeout: 5000 })
      .catch(async () => { throw new Error('after All: ' + await hash(page)); });
    assert(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => /hash|ev/i.test(k)).length === 0), 'filter stored in sessionStorage');
  });

  await step('switching from Hash Stats to another tab drops ev=', async () => {
    await clickEv(page, 'confirmed');
    await page.waitForFunction(() => location.hash === '#/analytics?tab=hashsizes&ev=confirmed', null, { timeout: 5000 });
    await page.click('#analyticsTabs [data-tab="topology"]');
    await page.waitForFunction(() => location.hash === '#/analytics?tab=topology', null, { timeout: 5000 })
      .catch(async () => { throw new Error('after the tab switch: ' + await hash(page)); });
  });

  await step('a hostile ?ev= falls back to All without a page error', async () => {
    const before = pageErrors.length;
    await coldLoad(page, '#/analytics?tab=hashsizes&ev=' + encodeURIComponent('x"],[data-hash-filter="unknown'));
    await expectEv(page, 'all');
    assert(await hash(page) === '#/analytics?tab=hashsizes', 'hash not canonical: ' + await hash(page));
    assert(pageErrors.length === before, 'page errors: ' + pageErrors.slice(before).join(' | '));
  });

  // A deep-linked sort does not only land in the URL and on the header: the
  // rows come out in that order (the unit test checks the headers only, its
  // fake DOM builds no rows). Read in the page, with the page's own collator.
  await step('?hssort=&hsdir= deep links list the rows in that order and mark that header only', async () => {
    const apiNodes = (await (await page.request.get(BASE + '/api/analytics/hash-sizes')).json()).nodes || [];
    const byAdverts = apiNodes.map((n) => n.adverts);
    assert(apiNodes.length > 10 && new Set(byAdverts).size >= 3, 'the fixture needs more than 10 nodes with differing adverts');
    assert(JSON.stringify(byAdverts) !== JSON.stringify(byAdverts.slice().sort((a, b) => a - b)) &&
           JSON.stringify(byAdverts) !== JSON.stringify(byAdverts.slice().sort((a, b) => b - a)), 'the server order is already sorted by adverts; the check proves nothing');
    for (const [col, dir] of [['adverts', 'desc'], ['adverts', 'asc'], ['name', 'asc'], ['name', 'desc']]) {
      const url = '#/analytics?tab=hashsizes&hssort=' + col + (dir === 'desc' ? '&hsdir=desc' : '');
      await coldLoad(page, url);
      await page.waitForSelector('#hashNodesTable tbody tr');
      const btn = page.locator('#hashNodesShowAll');
      if (await btn.isVisible() && (await btn.getAttribute('aria-expanded')) === 'false') {
        await btn.click();
        await page.waitForFunction(() => document.querySelector('#hashNodesShowAll').getAttribute('aria-expanded') === 'true');
      }
      const got = await page.evaluate(([c, d]) => {
        const t = document.getElementById('hashNodesTable');
        const collator = new Intl.Collator(navigator.languages, { sensitivity: 'base' });
        const marked = Array.from(t.querySelectorAll('thead th')).filter((th) => th.getAttribute('aria-sort') !== 'none').map((th) => th.dataset.hashSort + ':' + th.getAttribute('aria-sort'));
        const vals = Array.from(t.querySelectorAll('tbody:not([hidden]) tr')).map((tr) => {
          const cell = tr.querySelector('td.hash-node-col-' + c);
          return c === 'name' ? cell.querySelector('strong').textContent : parseInt(cell.textContent.replace(/[,.\s]/g, ''), 10);
        });
        let outOfOrder = -1;
        for (let i = 1; i < vals.length && outOfOrder < 0; i++) {
          const cmp = c === 'name' ? collator.compare(vals[i - 1], vals[i]) : vals[i - 1] - vals[i];
          if (d === 'asc' ? cmp > 0 : cmp < 0) outOfOrder = i;
        }
        return { marked, n: vals.length, outOfOrder, vals: vals.slice(0, 6) };
      }, [col, dir]);
      assert(JSON.stringify(got.marked) === JSON.stringify([col + ':' + (dir === 'asc' ? 'ascending' : 'descending')]), url + ': aria-sort ' + JSON.stringify(got.marked));
      assert(got.n === apiNodes.length, url + ': ' + got.n + ' rows, ' + apiNodes.length + ' nodes');
      assert(got.outOfOrder < 0, url + ': row ' + got.outOfOrder + ' is out of ' + dir + ' order: ' + JSON.stringify(got.vals));
      assert(await hash(page) === url, url + ': URL became ' + await hash(page));
    }
  });

  await step('an old ?mbf= link opens on All and drops the key without a page error', async () => {
    const before = pageErrors.length;
    await coldLoad(page, '#/analytics?tab=hashsizes&mbf=confirmed');
    await expectEv(page, 'all');
    assert(await hash(page) === '#/analytics?tab=hashsizes', 'hash not canonical: ' + await hash(page));
    assert(pageErrors.length === before, 'page errors: ' + pageErrors.slice(before).join(' | '));
  });

  await browser.close();

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-205-analytics-subtab-deeplinks-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-205-analytics-subtab-deeplinks-e2e.js: PASS');
})();
