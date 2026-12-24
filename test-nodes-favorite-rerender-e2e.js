// test-nodes-favorite-rerender-e2e.js
//
// Self-contained real-browser regression test (no BASE_URL / live server
// needed, unlike the other -e2e.js files) for a reviewfix on top of #1889
// (commit 9a9103b2):
//
//   Root cause: bindFavStars(tbody) (public/nodes.js's renderRows()) never
//   passed an onToggle callback, so a favorite click updated localStorage
//   and the star icon but never re-rendered the table. computeDisplayOrder
//   (nodes.js) -- the single order helper both renderRows() and the JSON
//   export call -- reads the favorites list live, so the export would
//   immediately reflect a newly-favorited node's position while the DOM
//   table kept showing the OLD order until some unrelated re-render (a
//   sort click, a filter change) happened to catch up. That's a real
//   WYSIWYG violation: export and screen can visibly disagree.
//
//   Fix: bindFavStars(tbody, function () { renderRows(); }) -- the same
//   click that changes the favorite is now also the trigger that reorders
//   the table.
//
// This test loads the REAL public/app.js (for the real bindFavStars,
// getFavorites, toggleFavorite) and the REAL public/nodes.js (for the real
// renderRows/computeDisplayOrder) into a blank Chromium page, with minimal
// stubs for only the non-DOM globals they need (network/API, other page
// modules) -- document, querySelectorAll, addEventListener, click, focus,
// closest etc. are the browser's own real implementations. It drives an
// actual click on an actual rendered <button class="fav-star">, not a
// direct call to computeDisplayOrder() in isolation and not a source-regex
// check.
//
// #1658: the same redraw used to put the focus on the row, so a second Space
// on the star selected the node. The focus now stays on the star in the
// node's row wherever it moved (TableFocus.capture/target, as on Observers
// #1632); a node that leaves the list gives the row in its place, the last
// row, or the table header. Space is pressed twice with real keys at
// 1280x800 and 375x560.
'use strict';
const { chromium } = require('playwright');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

const APP_JS = path.join(__dirname, 'public', 'app.js');
const NODES_JS = path.join(__dirname, 'public', 'nodes.js');
const NODES_EXPORT_JS = path.join(__dirname, 'public', 'nodes-export.js');

// nodes.js reads localStorage at top-level (e.g. the last-heard filter
// default), and localStorage throws a SecurityError on the opaque origin
// of about:blank/data: pages -- so this needs a real http(s) origin, not
// page.setContent() on a blank page. A trivial local static server gives
// one without any live CoreScope server or network access.
function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      // #1658: a sortable header that takes the focus, as TableSort makes
      // it on the real page: where the focus goes when no row is left.
      res.end('<!DOCTYPE html><html><body><table id="nodesTable"><thead><tr><th tabindex="0" data-sort-key="name">Name</th></tr></thead><tbody id="nodesBody"></tbody></table></body></html>');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function makePage(browser, baseUrl, opts) {
  // A fresh context per test -- not just a fresh page -- so localStorage
  // (favorites, claimed nodes) never leaks between test cases.
  const context = await browser.newContext(opts || {});
  const page = await context.newPage();
  const requests = [];
  // Only /api/* requests count as "the click triggered a network call" --
  // the row template also references a static SVG icon sprite
  // (phosphor-sprite.svg) via <use href="...">, which browsers fetch as a
  // native side effect of rendering ANY row with a star/badge icon,
  // regardless of this fix. That's a decorative static asset, not
  // application data traffic, and would fire on the very first render too.
  page.on('request', req => { if (/\/api\//.test(req.url())) requests.push(req.url()); });

  await page.goto(baseUrl);

  // Minimal non-DOM stubs. Everything DOM-related is the browser's own
  // real engine -- nothing about querySelectorAll/addEventListener/click/
  // focus/closest is faked here.
  await page.evaluate(() => {
    window.api = function () { return Promise.resolve({}); };
    window.invalidateApiCache = function () {};
    window.nodePassesGeoFilter = function () { return true; };
    window.MC_GEO_FILTER = null;
    window.ROLE_COLORS = { repeater: '#111', room: '#222', companion: '#333', sensor: '#444' };
    window.ROLE_STYLE = {};
    window.TYPE_COLORS = {};
    window.getNodeStatus = function () { return 'active'; };
    window.getHealthThresholds = function () { return { staleMs: 1, degradedMs: 1, silentMs: 1 }; };
    window.timeAgo = function () { return ''; };
    window.debounce = function (fn) { return fn; };
    window.initTabBar = function () {};
    window.makeColumnsResizable = function () {};
    window.CLIENT_TTL = { nodeList: 0, nodeDetail: 0, nodeHealth: 0 };
    window.RegionFilter = { init(){}, onChange(){ return () => {}; }, offChange(){}, getRegionParam(){ return ''; } };
    window.AreaFilter = { init(){}, onChange(){ return () => {}; }, offChange(){}, getAreaParam(){ return ''; }, getSelected(){ return null; } };
    window.getFleetSkew = function () { return Promise.resolve({}); };
    window.onWS = function () {};
    window.offWS = function () {};
    window.debouncedOnWS = function () { return function () {}; };
    window.getHashParams = function () { return new URLSearchParams(); };
    window.registerPage = function () {};
  });

  // Real app.js (bindFavStars, getFavorites, toggleFavorite, favStar,
  // escapeHtml, truncate, ...), real nodes.js (renderRows,
  // computeDisplayOrder), real nodes-export.js (NodesExport).
  await page.addScriptTag({ path: APP_JS });
  // #1018: index.html loads my-nodes.js before nodes.js; #342 M2:
  // favorites.js (the favorites store app.js reads) right after it.
  await page.addScriptTag({ path: path.join(__dirname, 'public', 'my-nodes.js') });
  await page.addScriptTag({ path: path.join(__dirname, 'public', 'favorites.js') });
  // #1658: index.html loads table-focus.js before nodes.js.
  await page.addScriptTag({ path: path.join(__dirname, 'public', 'table-focus.js') });
  await page.addScriptTag({ path: NODES_JS });
  await page.addScriptTag({ path: NODES_EXPORT_JS });

  return { page, context, requests };
}

// A real, human-readable id like "bravo" is not valid hex (r/v/o aren't
// hex digits) -- nodes-export.js's strict /^[0-9a-fA-F]{64}$/ validation
// (by design, see #1889 review fix 3) correctly rejects it, so padding
// the id directly would silently make every export empty and mask real
// bugs behind a fixture bug. Hash the id into a genuine 64-hex pubkey
// instead; `name` stays human-readable for assertions/debugging.
function node(id, patch) {
  return Object.assign({
    public_key: crypto.createHash('sha256').update(id).digest('hex'),
    name: id,
    role: 'repeater',
    lat: 55.0, lon: 10.0,
    last_seen: '2026-01-01T00:00:00Z',
    advert_count: 1,
  }, patch || {});
}

async function domOrder(page) {
  return page.$$eval('#nodesBody tr[data-key]', rows => rows.map(r => r.getAttribute('data-key')));
}

async function seedAndRender(page, fixture, sortState) {
  await page.evaluate(function (args) {
    window._nodesSetFiltered(args.fixture);
    window._nodesSetSortState(args.sortState);
    window._nodesRenderRows();
  }, { fixture: fixture, sortState: sortState || { column: 'name', direction: 'asc' } });
}

(async () => {
  const server = await startServer();
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = await chromium.launch();

  await test('clicking a favorite star re-renders the table immediately, without any sort/filter change', async () => {
    const { page, context, requests } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    const bravo = node('bravo', { name: 'Bravo' });
    await seedAndRender(page, [alpha, bravo]);

    const before = await domOrder(page);
    if (before.join(',') !== [alpha.public_key, bravo.public_key].join(',')) {
      throw new Error('unexpected initial DOM order: ' + before.join(','));
    }

    // Watch for recursive re-render: count actual tbody childList mutation
    // batches triggered by the click (not function-call instrumentation,
    // which the closure-captured onToggle callback would bypass).
    await page.evaluate(() => {
      window.__mutationBatches = 0;
      const mo = new MutationObserver(() => { window.__mutationBatches++; });
      mo.observe(document.getElementById('nodesBody'), { childList: true });
      window.__mo = mo;
    });

    const requestCountBefore = requests.length;

    // Real click on the real rendered star button -- no test-driven
    // renderRows()/sort/filter call follows this.
    await page.click('button[data-fav="' + bravo.public_key + '"]');
    await page.waitForTimeout(50); // let the MutationObserver microtask flush

    const after = await domOrder(page);
    if (after.join(',') !== [bravo.public_key, alpha.public_key].join(',')) {
      throw new Error('DOM did not reorder after the favorite click (stale table), got: ' + after.join(','));
    }

    const mutationBatches = await page.evaluate(() => window.__mutationBatches);
    if (mutationBatches !== 1) {
      throw new Error('expected exactly 1 tbody re-render from the click (no recursive re-render), got ' + mutationBatches);
    }

    if (requests.length !== requestCountBefore) {
      throw new Error('favorite click triggered ' + (requests.length - requestCountBefore) +
        ' unexpected network request(s): ' + requests.slice(requestCountBefore).join(','));
    }

    const computed = await page.evaluate(() => {
      const nodes = window._nodesGetFiltered();
      return window._nodesComputeDisplayOrder(nodes.slice()).map(n => n.public_key);
    });
    if (JSON.stringify(computed) !== JSON.stringify(after)) {
      throw new Error('DOM order does not match computeDisplayOrder(): ' + JSON.stringify({ computed, dom: after }));
    }

    const exportOrder = await page.evaluate(() => {
      const nodes = window._nodesGetFiltered();
      const ordered = window._nodesComputeDisplayOrder(nodes.slice());
      return window.NodesExport.buildContacts(ordered).contacts.map(c => c.public_key);
    });
    if (JSON.stringify(exportOrder) !== JSON.stringify(after)) {
      throw new Error('export order does not match DOM order immediately after the click (WYSIWYG violated): ' +
        JSON.stringify({ exportOrder, dom: after }));
    }

    await context.close();
  });

  await test('un-favoriting moves the node back to its normal sorted place immediately', async () => {
    const { page, context } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    const bravo = node('bravo', { name: 'Bravo' });
    await seedAndRender(page, [alpha, bravo]);

    // Favorite Bravo (-> leads), then un-favorite it (-> back to normal
    // alphabetic position), both via real clicks on the real button.
    await page.click('button[data-fav="' + bravo.public_key + '"]');
    let order = await domOrder(page);
    if (order[0] !== bravo.public_key) throw new Error('precondition failed: favoriting should have moved Bravo first, got ' + order.join(','));

    // The button is a fresh DOM node after the re-render -- re-query it.
    await page.click('button[data-fav="' + bravo.public_key + '"]');
    order = await domOrder(page);
    if (order.join(',') !== [alpha.public_key, bravo.public_key].join(',')) {
      throw new Error('un-favoriting did not restore normal sorted order immediately, got: ' + order.join(','));
    }

    await context.close();
  });

  await test('a claimed node stays ahead of a favorited (but not claimed) node', async () => {
    const { page, context } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    const bravo = node('bravo', { name: 'Bravo' });
    const charlie = node('charlie', { name: 'Charlie' });
    await page.evaluate(pubkey => {
      localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey }]));
    }, charlie.public_key);
    await seedAndRender(page, [alpha, bravo, charlie]);

    const before = await domOrder(page);
    if (before[0] !== charlie.public_key) {
      throw new Error('precondition failed: claimed Charlie should lead before any favorite, got ' + before.join(','));
    }

    await page.click('button[data-fav="' + bravo.public_key + '"]');
    const after = await domOrder(page);
    if (after.join(',') !== [charlie.public_key, bravo.public_key, alpha.public_key].join(',')) {
      throw new Error('claimed node must stay ahead of the newly-favorited node, got: ' + after.join(','));
    }

    await context.close();
  });

  // #1658: the focus stays on the star through the redraw a toggle causes,
  // in the node's row wherever the redraw put it (TableFocus.capture and
  // TableFocus.target, as on Observers, #1632).
  await test('a click on a star leaves the focus on that star in its moved row, with no focus ring', async () => {
    const { page, context } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    const bravo = node('bravo', { name: 'Bravo' });
    await seedAndRender(page, [alpha, bravo]);

    await page.click('button[data-fav="' + bravo.public_key + '"]');

    const f = await focusInfo(page);
    if (f.star !== bravo.public_key || f.row !== 0) {
      throw new Error('after the click the focus is not on the favorited star in its moved row: ' + JSON.stringify(f));
    }
    // A click shows no focus ring, as before (#1658: a click behaves as before).
    if (f.focusVisible) throw new Error('the star shows a focus ring after a click');

    await context.close();
  });

  async function focusInfo(page) {
    return page.evaluate(() => {
      const el = document.activeElement;
      const tr = el && el.closest && el.closest('#nodesBody tr[data-key]');
      return {
        tag: el && el.tagName,
        star: el && el.matches('.fav-star') ? el.getAttribute('data-fav') : null,
        pressed: el && el.getAttribute ? el.getAttribute('aria-pressed') : null,
        row: tr ? tr.sectionRowIndex : -1,
        rowKey: tr ? tr.getAttribute('data-key') : null,
        header: !!(el && el.closest && el.closest('#nodesTable thead')),
        focusVisible: !!(el && el.matches && el.matches(':focus-visible')),
      };
    });
  }

  // Focus the row (as Tab reaches it), then Tab to its star, the row's first
  // control: real keys only.
  async function tabToStar(page, pk) {
    await page.evaluate(k => document.querySelector('#nodesBody tr[data-key="' + k + '"]').focus(), pk);
    await page.keyboard.press('Tab');
    const f = await focusInfo(page);
    if (f.star !== pk) throw new Error('Tab from the row did not reach its star: ' + JSON.stringify(f));
  }

  for (const [w, h, touch] of [[1280, 800, false], [375, 560, true]]) {
    const at = w + 'x' + h;

    await test(at + ': Space on a star twice toggles it on and off, the focus stays on that star as its row moves', async () => {
      const { page, context } = await makePage(browser, baseUrl, { viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
      const alpha = node('alpha', { name: 'Alpha' });
      const bravo = node('bravo', { name: 'Bravo' });
      const charlie = node('charlie', { name: 'Charlie' });
      await seedAndRender(page, [alpha, bravo, charlie]);
      await tabToStar(page, charlie.public_key);

      await page.keyboard.press('Space');
      let f = await focusInfo(page);
      if (f.star !== charlie.public_key || f.pressed !== 'true' || f.row !== 0) {
        throw new Error('after the first Space the focus is not on the on star of Charlie, now first: ' + JSON.stringify(f));
      }
      if (!f.focusVisible) throw new Error('the star lost its keyboard focus ring after the first Space');

      // The second Space goes to the same star, with no Tab in between.
      await page.keyboard.press('Space');
      f = await focusInfo(page);
      if (f.star !== charlie.public_key || f.pressed !== 'false' || f.row !== 2) {
        throw new Error('after the second Space the focus is not on the off star of Charlie, back last: ' + JSON.stringify(f));
      }
      const order = await domOrder(page);
      if (order.join(',') !== [alpha.public_key, bravo.public_key, charlie.public_key].join(',')) {
        throw new Error('the second Space did not restore the order: ' + order.join(','));
      }
      const favs = await page.evaluate(() => getFavorites());
      if (favs.length) throw new Error('favorites after two toggles: ' + JSON.stringify(favs));

      await context.close();
    });

    await test(at + ': a ' + (touch ? 'tap' : 'click') + ' on a star toggles it and reorders, as before', async () => {
      const { page, context } = await makePage(browser, baseUrl, { viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
      const alpha = node('alpha', { name: 'Alpha' });
      const bravo = node('bravo', { name: 'Bravo' });
      await seedAndRender(page, [alpha, bravo]);
      const star = page.locator('button[data-fav="' + bravo.public_key + '"]');
      if (touch) await star.tap(); else await star.click();
      const order = await domOrder(page);
      if (order[0] !== bravo.public_key) throw new Error('the ' + (touch ? 'tap' : 'click') + ' did not move Bravo first: ' + order.join(','));
      const f = await focusInfo(page);
      if (f.tag === 'BODY') throw new Error('the focus fell to <body>');
      if (f.focusVisible) throw new Error('a focus ring shows after a ' + (touch ? 'tap' : 'click'));
      await context.close();
    });
  }

  await test('a focused star whose node leaves the list gives the row now in its place, not <body>', async () => {
    const { page, context } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    const bravo = node('bravo', { name: 'Bravo' });
    const charlie = node('charlie', { name: 'Charlie' });
    const delta = node('delta', { name: 'Delta' });
    await seedAndRender(page, [alpha, bravo, charlie, delta]);
    await tabToStar(page, bravo.public_key);

    // A redraw without Bravo (a WS update, a filter): Charlie now sits where
    // Bravo was, and is not the last row.
    await page.evaluate(keep => { window._nodesSetFiltered(window._nodesGetFiltered().filter(n => keep.includes(n.public_key))); window._nodesRenderRows(); },
      [alpha.public_key, charlie.public_key, delta.public_key]);
    let f = await focusInfo(page);
    if (f.star !== charlie.public_key || f.row !== 1) {
      throw new Error('the focus did not go to the star of the row now in the gone row\'s place: ' + JSON.stringify(f));
    }

    // The last row gone: the row now last.
    await page.evaluate(() => { window._nodesSetFiltered(window._nodesGetFiltered().slice(0, 1)); window._nodesRenderRows(); });
    f = await focusInfo(page);
    if (f.star !== alpha.public_key || f.row !== 0) {
      throw new Error('the focus did not go to the star of the last row left: ' + JSON.stringify(f));
    }

    // No node left ("No nodes found"): the table's first control, the header.
    await page.evaluate(() => { window._nodesSetFiltered([]); window._nodesRenderRows(); });
    f = await focusInfo(page);
    if (!f.header) throw new Error('with no row left the focus did not go to the table header: ' + JSON.stringify(f));

    await context.close();
  });

  await test('Space on a star deep in a long list does not scroll, though its row moves first', async () => {
    const { page, context } = await makePage(browser, baseUrl, { viewport: { width: 375, height: 560 } });
    const many = Array.from({ length: 80 }, (_, i) => node('n' + i, { name: 'Node ' + String(i).padStart(3, '0') }));
    await seedAndRender(page, many);
    await tabToStar(page, many[60].public_key);
    const before = await page.evaluate(() => window.scrollY);
    if (before < 300) throw new Error('precondition: the list is not scrolled, scrollY ' + before);

    await page.keyboard.press('Space');
    const f = await focusInfo(page);
    if (f.star !== many[60].public_key || f.row !== 0) throw new Error('the focus is not on the star, now first: ' + JSON.stringify(f));
    const after = await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok(window.scrollY)))));
    if (after !== before) throw new Error('Space scrolled the list from ' + before + ' to ' + after);
    await context.close();
  });

  await test('a focused row (not its star) keeps the focus on that row through a redraw that moves it (#1616)', async () => {
    const { page, context } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    const bravo = node('bravo', { name: 'Bravo' });
    await seedAndRender(page, [alpha, bravo]);
    await page.evaluate(pk => {
      document.querySelector('#nodesBody tr[data-key="' + pk + '"]').focus();
      localStorage.setItem('meshcore-favorites', JSON.stringify([pk]));
      window._nodesRenderRows();
    }, bravo.public_key);
    const f = await focusInfo(page);
    if (f.tag !== 'TR' || f.rowKey !== bravo.public_key || f.row !== 0) {
      throw new Error('the focus did not stay on the moved row: ' + JSON.stringify(f));
    }
    await context.close();
  });

  await test('a redraw while the focus is outside the table leaves it there', async () => {
    const { page, context } = await makePage(browser, baseUrl);
    const alpha = node('alpha', { name: 'Alpha' });
    await seedAndRender(page, [alpha]);
    await page.evaluate(() => {
      const b = document.createElement('button'); b.id = 'outside'; b.textContent = 'x';
      document.body.appendChild(b); b.focus();
      window._nodesRenderRows();
    });
    const id = await page.evaluate(() => document.activeElement.id);
    if (id !== 'outside') throw new Error('the redraw moved a focus outside the table to ' + id);
    await context.close();
  });

  await browser.close();
  await new Promise((resolve) => server.close(resolve));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
