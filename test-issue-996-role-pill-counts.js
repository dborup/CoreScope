/* #996: the Nodes page role pills ("178 Repeaters") must count the list the
 * Area (?area=) and DAGI (?kommune= etc.) filters produce, zero included.
 *
 * The server's `counts` are always whole-table (GetAllRoleCounts), so under a
 * scope filter the pills are counted client-side from every fetched page.
 * Without a scope filter the server counts are shown exactly as before.
 *
 * Drives the real loadNodes() pipeline through pageMod().init() and reads the
 * rendered #nodeCounts HTML (same harness as test-nodes-geo-scope-filter.js).
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function makeEnv({ fixture, pages = null, area = '', dagi = '', region = '', serverCounts, emptyAsNull = false }) {
  const ctx = {
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ style: {}, classList: { add(){}, remove(){}, toggle(){}, contains(){ return false; } }, appendChild(){}, addEventListener(){} }),
      head: { appendChild: () => {} },
      addEventListener: () => {}, removeEventListener: () => {},
      querySelectorAll: () => [], querySelector: () => null,
    },
    console, Date, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    Promise, Map, Set, URLSearchParams,
    performance: { now: () => Date.now() },
    localStorage: (() => { const s = {}; return { getItem: k => s[k] || null, setItem: (k, v) => { s[k] = String(v); }, removeItem: k => { delete s[k]; } }; })(),
    location: { hash: '' },
    CustomEvent: class CustomEvent {},
  };
  ctx.getHashParams = () => new URLSearchParams(ctx.location.hash.split('?')[1] || '');
  vm.createContext(ctx);
  const els = {};
  ctx.document.getElementById = (id) => els[id] || (els[id] = {
    id, innerHTML: '', textContent: '', value: '', scrollTop: 0, style: {}, dataset: {},
    classList: { add(){}, remove(){}, toggle(){}, contains(){ return false; } },
    addEventListener() {}, removeEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; }, contains() { return false; },
    getAttribute() { return null; }, setAttribute() {}, appendChild() {},
  });
  const urls = [];
  ctx.api = (url) => {
    if (url.indexOf('/nodes?') === 0) urls.push(url);
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    const offset = parseInt(params.get('offset') || '0', 10);
    const limit = parseInt(params.get('limit') || '500', 10);
    // `pages` serves fixed pages by index, so a test can make them overlap
    // the way the server's scope-filter compensation loop does.
    const page = pages ? (pages[Math.floor(offset / limit)] || []) : fixture.slice(offset, offset + limit);
    // A post-filtered empty page is `[]` (nodes[:0] of a non-nil page); a
    // DB page that was already empty is `null` (Go nil slice).
    const nodes = !page.length && emptyAsNull ? null : page;
    return Promise.resolve({ nodes, total: page.length, counts: serverCounts });
  };
  ctx.invalidateApiCache = () => {};
  ctx.nodePassesGeoFilter = () => true;
  ctx.ROLE_COLORS = { repeater: 'var(--a)', room: 'var(--b)', companion: 'var(--c)', sensor: 'var(--d)' };
  ctx.ROLE_STYLE = {}; ctx.TYPE_COLORS = {};
  ctx.getNodeStatus = () => 'active';
  ctx.getHealthThresholds = () => ({ staleMs: 1, degradedMs: 1, silentMs: 1 });
  ctx.timeAgo = () => ''; ctx.truncate = (s) => s; ctx.escapeHtml = (s) => String(s || '');
  ctx.payloadTypeName = () => ''; ctx.payloadTypeColor = () => '';
  ctx.debounce = (fn) => fn; ctx.initTabBar = () => {};
  ctx.getFavorites = () => []; ctx.getStoredFavorites = () => []; ctx.favStar = () => ''; ctx.bindFavStars = () => {};
  ctx.makeColumnsResizable = () => {};
  ctx.CLIENT_TTL = { nodeList: 0, nodeDetail: 0, nodeHealth: 0 };
  ctx.RegionFilter = { init(){}, onChange(){ return () => {}; }, offChange(){}, getRegionParam(){ return region; } };
  let areaChanged = null;
  ctx.AreaFilter = { init(){}, onChange(fn){ areaChanged = fn; return fn; }, offChange(){}, getAreaParam(){ return area; } };
  if (dagi) {
    ctx.window.DagiFilter = {
      init(){}, onChange(){ return () => {}; }, offChange(){}, release(){},
      ready: () => Promise.resolve(), queryString: () => '&' + dagi, hashParam: () => dagi,
      hiddenNotice: () => '',
    };
  }
  ctx.getFleetSkew = () => Promise.resolve({});
  // loadNodes() reads the claimed My Mesh nodes (#1020); none here.
  ctx.MyNodes = { list: () => [], localList: () => [], keys: () => [] };
  ctx.onWS = () => {}; ctx.offWS = () => {}; ctx.debouncedOnWS = () => () => {};
  let pageMod = null;
  ctx.registerPage = (name, h) => { pageMod = h; };
  // nodes.js pages with app.js's nextNodesOffset (#1057); use the real one.
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/app.js'), 'utf8')
    .match(/\nfunction nextNodesOffset\([\s\S]*?\n}\n/)[0], ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/nodes.js'), 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  return {
    ctx, els, urls, init: () => pageMod.init(ctx.document.getElementById('page')),
    setArea(v, rows) { area = v; fixture = rows; areaChanged(); },
  };
}

async function settle() { for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r)); }

function pills(env) {
  const out = {};
  const re = /(\d+) (Repeaters|Rooms|Companions|Sensors)</g;
  let m;
  while ((m = re.exec(env.els.nodeCounts ? env.els.nodeCounts.innerHTML : ''))) out[m[2].toLowerCase()] = Number(m[1]);
  return out;
}

function node(i, role, extra) {
  return Object.assign({
    public_key: role.slice(0, 3) + String(i).padStart(61, '0'),
    name: role + i, role, advert_count: 1, last_seen: new Date().toISOString(),
  }, extra || {});
}

function fixtureOf(spec) {
  const out = [];
  let i = 0;
  for (const [role, n] of Object.entries(spec)) for (let k = 0; k < n; k++) out.push(node(i++, role));
  return out;
}

const WHOLE = { repeaters: 178, rooms: 9, companions: 400, sensors: 3 };

console.log('=== #996: Nodes role pills follow the Area and DAGI filters ===');

(async () => {
  await test('no scope filter: pills show the server counts unchanged', async () => {
    const env = makeEnv({ fixture: fixtureOf({ repeater: 2, companion: 1 }), serverCounts: WHOLE });
    env.init(); await settle();
    assert.deepStrictEqual(pills(env), WHOLE);
  });

  await test('?area=: pills count the filtered rows, not the whole-list counts', async () => {
    const env = makeEnv({ fixture: fixtureOf({ repeater: 3, room: 1, companion: 2 }), area: 'AAR', serverCounts: WHOLE });
    env.init(); await settle();
    assert.ok(env.urls[0].includes('area=AAR'), 'area param was sent');
    assert.deepStrictEqual(pills(env), { repeaters: 3, rooms: 1, companions: 2, sensors: 0 });
  });

  await test('?kommune=: pills count the filtered rows', async () => {
    const env = makeEnv({ fixture: fixtureOf({ repeater: 1, sensor: 2 }), dagi: 'kommune=0751', serverCounts: WHOLE });
    env.init(); await settle();
    assert.ok(env.urls[0].includes('kommune=0751'), 'DAGI param was sent');
    assert.deepStrictEqual(pills(env), { repeaters: 1, rooms: 0, companions: 0, sensors: 2 });
  });

  await test('a DAGI filter that matches nothing (nodes: []) shows all zero', async () => {
    const env = makeEnv({ fixture: [], dagi: 'kommune=0751', serverCounts: WHOLE });
    env.init(); await settle();
    assert.deepStrictEqual(pills(env), { repeaters: 0, rooms: 0, companions: 0, sensors: 0 });
  });

  await test('an area that matches nothing (nodes: null) shows all zero', async () => {
    const env = makeEnv({ fixture: [], area: 'NOPE', serverCounts: WHOLE, emptyAsNull: true });
    env.init(); await settle();
    assert.deepStrictEqual(pills(env), { repeaters: 0, rooms: 0, companions: 0, sensors: 0 });
  });

  await test('switching from no filter to an area that matches nothing (nodes: null) drops the old counts', async () => {
    const env = makeEnv({ fixture: fixtureOf({ repeater: 2 }), serverCounts: WHOLE, emptyAsNull: true });
    env.init(); await settle();
    assert.deepStrictEqual(pills(env), WHOLE, 'unscoped first');
    env.setArea('NOPE', []); await settle();
    assert.ok(env.urls[env.urls.length - 1].includes('area=NOPE'), 'refetched with the area');
    assert.deepStrictEqual(pills(env), { repeaters: 0, rooms: 0, companions: 0, sensors: 0 });
  });

  await test('counts span every fetched page (pagination), not only the first', async () => {
    const env = makeEnv({ fixture: fixtureOf({ companion: 450, repeater: 120 }), area: 'AAR', serverCounts: WHOLE });
    env.init(); await settle();
    assert.ok(env.urls.length >= 2, 'more than one page was fetched');
    assert.deepStrictEqual(pills(env), { repeaters: 120, rooms: 0, companions: 450, sensors: 0 });
  });

  await test('overlapping pages are counted once (the deduplicated rows, not every page served)', async () => {
    // Under a scope filter the server re-serves rows on the next offset:
    // page 2 repeats 300 of page 1's keys. 530 distinct nodes in total.
    const all = fixtureOf({ companion: 450, repeater: 80 });
    const env = makeEnv({ fixture: all, pages: [all.slice(0, 500), all.slice(200, 530)], area: 'AAR', serverCounts: WHOLE });
    env.init(); await settle();
    assert.strictEqual(env.urls.length, 2, 'both pages were fetched');
    assert.strictEqual(env.ctx.window._nodesGetFiltered().length, 530, 'list shows 530 rows');
    assert.deepStrictEqual(pills(env), { repeaters: 80, rooms: 0, companions: 450, sensors: 0 });
  });

  await test('?region= alone keeps the server counts (unchanged, out of #996 scope)', async () => {
    const env = makeEnv({ fixture: fixtureOf({ repeater: 2, companion: 1 }), region: 'SJC', serverCounts: WHOLE });
    env.init(); await settle();
    assert.ok(env.urls[0].includes('region=SJC'), 'region param was sent');
    assert.deepStrictEqual(pills(env), WHOLE);
  });

  await test('rows the list drops as corrupt are not counted; role case is ignored', async () => {
    const fx = [node(1, 'repeater'), node(2, 'repeater', { role: 'Repeater' }),
      node(3, 'repeater', { public_key: 'abcd' }), node(4, 'room', { name: '', advert_count: 0 })];
    const env = makeEnv({ fixture: fx, area: 'AAR', serverCounts: WHOLE });
    env.init(); await settle();
    assert.strictEqual(env.ctx.window._nodesGetFiltered().length, 2, 'list shows 2 rows');
    assert.deepStrictEqual(pills(env), { repeaters: 2, rooms: 0, companions: 0, sensors: 0 });
  });

  await test('the role tab does not change the scoped pills (whole filtered list, as unscoped)', async () => {
    const env = makeEnv({ fixture: fixtureOf({ repeater: 2, companion: 3 }), area: 'AAR', serverCounts: WHOLE });
    env.ctx.location.hash = '#/nodes?tab=repeater';
    env.init(); await settle();
    assert.deepStrictEqual(pills(env), { repeaters: 2, rooms: 0, companions: 3, sensors: 0 });
  });

  console.log(`\n  #996 role pill counts: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
