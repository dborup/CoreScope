/* Issue #740 M1: the node's postnummer and kommune ("Place").
 *
 * GET /api/nodes/{pk} carries node.place = {postnummer: {code, name},
 * kommune: {code, name}} (postnummer may be absent). This test loads the
 * real public/app.js and public/nodes.js in a vm sandbox and checks the
 * value the side pane and the node page put in their "Place" row:
 *   - "8600 Silkeborg · Silkeborg Kommune", the postnummer a link to the
 *     existing #/nodes?postnr=8600 DAGI filter;
 *   - no row without a place (or without its kommune);
 *   - node-controlled text escaped (a name with <b>);
 *   - Christiansø, a DAGI kommune feature that is no kommune, without
 *     the "Kommune" suffix;
 *   - only the kommune when there is no postnummer.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function makeSandbox(fetchImpl) {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      body: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp,
    Error, TypeError, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout,
    setInterval: () => {}, clearInterval: () => {},
    fetch: fetchImpl || (() => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({}) })),
    performance: { now: () => Date.now() },
    localStorage: (() => {
      const store = {};
      return {
        getItem: k => store[k] || null,
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: k => { delete store[k]; },
      };
    })(),
    location: { hash: '' },
    CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener: () => {}, dispatchEvent: () => {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
  };
  ctx.getHashParams = function () { return new URLSearchParams(''); };
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => {}, getSelected: () => null, onRegionChange: () => {} };
  ctx.onWS = () => {};
  ctx.offWS = () => {};
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => '';
  ctx.bindFavStars = () => {};
  ctx.getFavorites = () => [];
  ctx.isFavorite = () => false;
  ctx.connectWS = () => {};
  ctx.HopResolver = { init: () => {}, resolve: () => ({}), ready: () => false };
  ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 };
  ctx.initTabBar = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.debounce = (fn) => fn;
  vm.createContext(ctx);
  return ctx;
}
function loadInCtx(ctx, file) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}


function load() {
  const ctx = makeSandbox();
  loadInCtx(ctx, __dirname + '/public/app.js');
  loadInCtx(ctx, __dirname + '/public/nodes.js');
  assert.strictEqual(typeof ctx._nodesRenderNodePlace, 'function', 'window._nodesRenderNodePlace is not exported');
  return ctx;
}

const SILKEBORG = { postnummer: { code: '8600', name: 'Silkeborg' }, kommune: { code: '0740', name: 'Silkeborg' } };

(async () => {
  console.log('\n=== issue #740 M1: node place row ===');

  await test('a place renders the postnummer link and the kommune', () => {
    const html = load()._nodesRenderNodePlace(SILKEBORG);
    assert.strictEqual(html,
      '<a href="#/nodes?postnr=8600" class="node-place-postnr">8600 Silkeborg</a> · <span class="node-place-kommune">Silkeborg Kommune</span>');
  });

  await test('no place, or a place without a kommune, renders nothing', () => {
    const ctx = load();
    for (const p of [undefined, null, {}, { postnummer: SILKEBORG.postnummer }, { kommune: null }, { kommune: { code: '', name: '' } }]) {
      assert.strictEqual(ctx._nodesRenderNodePlace(p), '', JSON.stringify(p));
    }
  });

  await test('node-controlled text is escaped, the link code encoded', () => {
    const html = load()._nodesRenderNodePlace({
      postnummer: { code: '86"00&x=<b>', name: '<b>Silke</b>borg' },
      kommune: { code: '0740', name: 'Silke<img src=x onerror=alert(1)>' },
    });
    assert.ok(!/<b>|<img/.test(html), 'raw markup in ' + html);
    assert.ok(html.includes('href="#/nodes?postnr=86%2200%26x%3D%3Cb%3E"'), 'link: ' + html);
    assert.ok(html.includes('&lt;b&gt;Silke&lt;/b&gt;borg'), 'name: ' + html);
    assert.ok(html.includes('Silke&lt;img src=x onerror=alert(1)&gt; Kommune'), 'kommune: ' + html);
  });

  await test('Christiansø has no "Kommune" suffix', () => {
    const html = load()._nodesRenderNodePlace({ postnummer: { code: '3760', name: 'Gudhjem' }, kommune: { code: '0411', name: 'Christiansø' } });
    assert.ok(html.endsWith('<span class="node-place-kommune">Christiansø</span>'), html);
  });

  await test('Danish letters pass through unchanged', () => {
    const html = load()._nodesRenderNodePlace({ postnummer: { code: '5970', name: 'Ærøskøbing' }, kommune: { code: '0492', name: 'Ærø' } });
    assert.ok(html.includes('>5970 Ærøskøbing</a>') && html.includes('>Ærø Kommune<'), html);
  });

  await test('without a postnummer only the kommune shows', () => {
    const html = load()._nodesRenderNodePlace({ kommune: { code: '0751', name: 'Aarhus' } });
    assert.strictEqual(html, '<span class="node-place-kommune">Aarhus Kommune</span>');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
