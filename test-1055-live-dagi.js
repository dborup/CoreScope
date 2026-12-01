/* #1055 M2: unit tests for the Area and DAGI member filters on Live.
 *
 * The real code runs in vm contexts: scope-member-filter.js and
 * dagi-filter.js whole, and the Live functions sliced out of live.js
 * (renderPacketTree, passesLiveMemberFilters, syncLiveMemberScopes,
 * renderLiveScopeNotice, loadNodes), with their collaborators faked.
 *
 *  - renderPacketTree's rule order: region, then the member sets (Area AND
 *    DAGI), then the rest (scope colour, follow). A packet the member sets
 *    drop never arms a follow.
 *  - The notice ("only adverts are shown…") for Area, DAGI and both; the
 *    Packets text is unchanged.
 *  - One member set per selection, keyed on the checked DAGI query and the
 *    area param; the map's node request carries DagiFilter.queryString().
 *  - DagiFilter.writeHash(): the selection into the hash, kiosk= and
 *    follow= kept.
 *  - Perf: the member check over 30,000 Live-shaped messages.
 *
 * Usage: node test-1055-live-dagi.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const LIVE = fs.readFileSync(__dirname + '/public/live.js', 'utf8');
let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
async function settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); }

// The source of one top-level function of live.js (two-space indent), up
// to the next line that starts another one.
function liveFn(name) {
  const re = new RegExp('\\n  (?:async )?function ' + name + '\\(');
  const m = re.exec(LIVE);
  assert.ok(m, 'live.js has no function ' + name);
  const rest = LIVE.slice(m.index + 1);
  const next = /\n  (?:async )?function \w+\(|\n  \/\/ ===|\n  window\._live/.exec(rest.slice(10));
  return (next ? rest.slice(0, next.index + 10) : rest) + '\n';
}

function loadScopeFilter() {
  const ctx = { window: {}, Set, Promise, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/scope-member-filter.js', 'utf8'), ctx);
  return ctx.window.ScopeMemberFilter;
}

const PACKETS_TEXT = 'Danish-area filter: only adverts are shown, because other packets do not name their sender.';

// ---------- the notice ----------

test('advertsOnlyNotice: DAGI only is the Packets text, word for word', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyNotice({ dagi: true }), PACKETS_TEXT);
});

test('advertsOnlyNotice: Area only, both, and none', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyNotice({ area: true }),
    'Area filter: only adverts are shown, because other packets do not name their sender.');
  assert.strictEqual(S.advertsOnlyNotice({ area: true, dagi: true }),
    'Area and Danish-area filters: only adverts are shown, because other packets do not name their sender.');
  assert.strictEqual(S.advertsOnlyNotice({}), '');
  assert.strictEqual(S.advertsOnlyNotice(null), '');
});

test('packets.js builds its DAGI notice from the shared text, for DAGI only (no behaviour change)', () => {
  const src = fs.readFileSync(__dirname + '/public/packets.js', 'utf8');
  const fn = src.slice(src.indexOf('function renderDagiNotice('), src.indexOf('function resolveIncomingHops('));
  assert.ok(/ScopeMemberFilter\.advertsOnlyNotice\(\{ dagi: true \}\)/.test(fn), fn);
  assert.ok(!/only adverts are shown/.test(fn), 'packets.js still has its own copy of the text');
});

function noticeCtx(o) {
  const el = { textContent: '', hidden: true };
  let hiddenCalls = 0;
  const ctx = {
    console, Promise,
    ScopeMemberFilter: loadScopeFilter(),
    AreaFilter: { getAreaParam: () => o.area || '' },
    document: { getElementById: (id) => (id === 'liveScopeNotice' ? el : null) },
    liveNoticeGeneration: 0,
  };
  ctx.window = ctx;
  if (o.dagi !== undefined) {
    ctx.DagiFilter = {
      queryString: () => o.dagi,
      hiddenCount: () => { hiddenCalls++; return Promise.resolve(o.hidden || 0); },
      hiddenNotice: (n) => (n > 0 ? n + ' nodes have no position.' : ''),
    };
  }
  vm.createContext(ctx);
  vm.runInContext(liveFn('liveScopeSelection') + liveFn('renderLiveScopeNotice'), ctx);
  return { ctx, el, hiddenCalls: () => hiddenCalls };
}

test('Live notice: hidden with no selection', async () => {
  const t = noticeCtx({ dagi: '' });
  t.el.hidden = false; t.el.textContent = 'old';
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.el.hidden, true);
  assert.strictEqual(t.el.textContent, '');
  assert.strictEqual(t.hiddenCalls(), 0, 'no hidden-count request without DAGI');
});

test('Live notice: Area on the feed (decision 1) shows the Area text', async () => {
  const t = noticeCtx({ area: 'AARHUS' });
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.el.hidden, false);
  assert.match(t.el.textContent, /^Area filter: only adverts are shown/);
});

test('Live notice: a checked DAGI code shows the Packets text plus the hidden count', async () => {
  const t = noticeCtx({ dagi: '&kommune=0751', hidden: 4 });
  t.ctx.renderLiveScopeNotice();
  assert.strictEqual(t.el.textContent, PACKETS_TEXT, 'the text shows before the count answers');
  await settle();
  assert.strictEqual(t.el.textContent, PACKETS_TEXT + ' 4 nodes have no position.');
  assert.strictEqual(t.el.hidden, false);
});

test('Live notice: a late hidden count of an older selection does not come back', async () => {
  const t = noticeCtx({ dagi: '&kommune=0751', hidden: 4 });
  t.ctx.renderLiveScopeNotice();
  t.ctx.DagiFilter.queryString = () => '';
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.el.hidden, true);
  assert.strictEqual(t.el.textContent, '');
});

// ---------- the member sets ----------

function scopesCtx(o) {
  const requests = [];
  const ctx = {
    console, Promise, Set,
    ScopeMemberFilter: loadScopeFilter(),
    AreaFilter: { getAreaParam: () => o.area() },
    DagiFilter: { queryString: () => o.dagi() },
    getParsedDecoded: (p) => { try { return JSON.parse(p.decoded_json); } catch (e) { return null; } },
    fetchAllNodes: (q) => {
      requests.push(q);
      const members = /kommune=0751/.test(q) ? ['A1', 'A2'] : /area=AARHUS/.test(q) ? ['A1', 'A3'] : [];
      return Promise.resolve({ nodes: members.map((pk) => ({ public_key: pk })) });
    },
    memberScopes: null,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(liveFn('syncLiveMemberScopes') + liveFn('passesLiveMemberFilters'), ctx);
  return { ctx, requests };
}
const advert = (pk) => ({ hash: 'h' + pk, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { pubKey: pk } } });
const grpTxt = () => ({ hash: 'hg', decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { text: 'x' } } });

test('no selection: no set is made, nothing is fetched, everything passes', async () => {
  const t = scopesCtx({ area: () => '', dagi: () => '' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.ctx.memberScopes, null);
  assert.deepStrictEqual(t.requests, []);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt()]), true);
});

test('DAGI: one member request per selection; a member ADVERT passes, others and non-adverts do not', async () => {
  let dagi = '&kommune=0751';
  const t = scopesCtx({ area: () => '', dagi: () => dagi });
  t.ctx.syncLiveMemberScopes();
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A1')]), false, 'a packet passed before its set loaded');
  await settle();
  assert.deepStrictEqual(t.requests, ['&kommune=0751&geoFilter=0']);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A1'), advert('ZZ')]), true, 'the group is judged by its first observation');
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A3')]), false);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt()]), false);
  // A row-shaped replay packet (decoded_json only) is judged the same way.
  assert.strictEqual(t.ctx.passesLiveMemberFilters([{ decoded_json: '{"type":"ADVERT","public_key":"A2"}' }]), true);
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.requests.length, 1, 'the same selection fetched its set again');
  dagi = '';
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt()]), true, 'a clear still filters');
  assert.strictEqual(t.requests.length, 1);
});

test('Area AND DAGI: the sender must be in both (decision 1: Area filters the feed)', async () => {
  const t = scopesCtx({ area: () => 'AARHUS', dagi: () => '&kommune=0751' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.deepStrictEqual(t.requests.sort(), ['&area=AARHUS&geoFilter=0', '&kommune=0751&geoFilter=0']);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A1')]), true, 'in both');
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A2')]), false, 'DAGI only');
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A3')]), false, 'Area only');
});

test('Area alone filters the Live feed', async () => {
  const t = scopesCtx({ area: () => 'AARHUS', dagi: () => '' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A3')]), true);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A2')]), false);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt()]), false);
});

// ---------- renderPacketTree's rule order ----------

function treeCtx(o) {
  const calls = [];
  const STOP = new Error('stop');
  const ctx = {
    console, Object, Date,
    multibyteOnly: false, showOnlyFavorites: false, nodeFilterKeys: [],
    packetCount: 0, pktTimestamps: [],
    PAYLOAD_ICONS: {}, TYPE_COLORS: {},
    document: { getElementById: () => null },
    isScopedHidden: () => false,
    observerIataMap: {},
    packetMatchesRegion: () => { calls.push('region'); return o.region; },
    passesLiveMemberFilters: (pk) => { calls.push('member:' + pk[0].hash); return o.member; },
    scopeColorFor: () => { calls.push('scopeColor'); return null; },
    followArmed: true,
    VCR: { mode: 'LIVE' },
    followSettleMs: () => 0,
    startFollow: () => { calls.push('follow'); throw STOP; },
  };
  ctx.window = ctx;
  ctx.RegionFilter = { getSelected: () => (o.regionSel === undefined ? ['SJC'] : o.regionSel) };
  ctx.LiveFollow = { parseFollowParam: (h) => h };
  vm.createContext(ctx);
  vm.runInContext(liveFn('renderPacketTree'), ctx);
  return {
    calls,
    run(packets) {
      try { ctx.renderPacketTree(packets, false); } catch (e) { if (e !== STOP) throw e; }
      return calls;
    },
  };
}
const pkt = () => [advert('A1')];

test('rule order: a packet the region filter drops never reaches the member sets', () => {
  assert.deepStrictEqual(treeCtx({ region: false, member: true }).run(pkt()), ['region']);
});

test('rule order: the member sets come after region and before scope colour and follow', () => {
  assert.deepStrictEqual(treeCtx({ region: true, member: true }).run(pkt()),
    ['region', 'member:hA1', 'scopeColor', 'follow']);
});

test('rule order: a packet the member sets drop arms no follow and is not drawn', () => {
  assert.deepStrictEqual(treeCtx({ region: true, member: false }).run(pkt()), ['region', 'member:hA1']);
});

test('rule order: with no region selected the member sets still apply', () => {
  assert.deepStrictEqual(treeCtx({ region: true, member: false, regionSel: [] }).run(pkt()), ['member:hA1']);
});

// ---------- the map's nodes ----------

test('loadNodes: the Live map waits for DAGI and sends DagiFilter.queryString() beside the area', async () => {
  const start = LIVE.indexOf('  async function loadNodes(');
  const end = LIVE.indexOf('  // #984 — the neighbor-graph (hop affinity) poller', start);
  const queries = [];
  let ready = 0;
  const ctx = {
    liveGeneration: 1, console, Date,
    AreaFilter: { areaQueryString: () => '&area=AARHUS' },
    nodesLayer: { clearLayers() {} }, nodeMarkers: {}, nodeData: {},
    fetchAllNodes: (q) => { queries.push(q); return Promise.resolve({ nodes: [] }); },
    document: { getElementById: () => null },
    addNodeMarker() {}, startAffinityRefresh() {}, applyHeardFilter() {},
  };
  ctx.window = ctx;
  ctx.DagiFilter = { ready: () => { ready++; return Promise.resolve(); }, queryString: () => '&kommune=0751' };
  vm.createContext(ctx);
  vm.runInContext(LIVE.slice(start, end), ctx);
  await ctx.loadNodes();
  assert.strictEqual(ready, 1, 'loadNodes did not wait for the DAGI check');
  assert.strictEqual(queries.length, 1);
  assert.ok(queries[0].includes('&area=AARHUS'), queries[0]);
  assert.ok(queries[0].includes('&kommune=0751'), 'the map request lacks the DAGI param: ' + queries[0]);
});

// ---------- the one boundary slot (DagiOutline.applyBoundary) ----------

function boundaryWorld() {
  const ctx = { window: {}, Map, Promise, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/dagi-outline.js', 'utf8'), ctx);
  const onMap = new Set();
  const log = [];
  const map = { removeLayer: (l) => { onMap.delete(l); log.push('remove:' + l.name); } };
  const layer = (name) => ({ name, addTo: (m) => { onMap.add(layer[name] || (layer[name] = null)); onMap.add(name); log.push('add:' + name); } });
  const outline = {
    shown: null, visible: null, cleared: 0,
    show(q, o) { this.shown = { q, fit: o.fit }; }, setVisible(v) { this.visible = v; }, clear() { this.cleared++; this.shown = null; },
  };
  return { apply: ctx.window.DagiOutline.applyBoundary, map, layer, outline, log, onMap };
}

test('applyBoundary: an Area outline takes the slot from DAGI', () => {
  const w = boundaryWorld();
  const area = w.layer('area');
  const drawable = w.apply({ map: w.map, areaLayer: area, outline: w.outline, dagiQuery: 'layer=kommune&code=0751', on: true });
  assert.strictEqual(drawable, true);
  assert.deepStrictEqual(w.log, ['add:area']);
  assert.strictEqual(w.outline.cleared, 1, 'the DAGI outline stayed beside the Area one');
  assert.strictEqual(w.outline.shown, null);
});

test('applyBoundary: an Area outline still loading keeps the slot (no DAGI flash), and draws nothing yet', () => {
  const w = boundaryWorld();
  const drawable = w.apply({ map: w.map, areaLayer: null, areaPending: true, outline: w.outline, dagiQuery: 'layer=kommune&code=0751', on: true });
  assert.strictEqual(drawable, false);
  assert.strictEqual(w.outline.shown, null);
});

test('applyBoundary: DAGI alone draws its outline, visible per the checkbox, fitted only on a pick', () => {
  const w = boundaryWorld();
  assert.strictEqual(w.apply({ map: w.map, areaLayer: null, outline: w.outline, dagiQuery: 'layer=kommune&code=0751', on: false, fit: true }), true);
  assert.deepStrictEqual(w.outline.shown, { q: 'layer=kommune&code=0751', fit: true });
  assert.strictEqual(w.outline.visible, false);
  w.apply({ map: w.map, areaLayer: null, outline: w.outline, dagiQuery: 'layer=kommune&code=0751', on: true });
  assert.deepStrictEqual(w.outline.shown, { q: 'layer=kommune&code=0751', fit: false });
  assert.strictEqual(w.outline.visible, true);
});

test('applyBoundary: an Area layer with the checkbox off is taken off; nothing selected draws nothing', () => {
  const w = boundaryWorld();
  const area = w.layer('area');
  assert.strictEqual(w.apply({ map: w.map, areaLayer: area, outline: w.outline, dagiQuery: '', on: false }), true);
  assert.deepStrictEqual(w.log, ['remove:area']);
  assert.strictEqual(w.apply({ map: w.map, areaLayer: null, outline: null, dagiQuery: '', on: true }), false);
});

test('live.js: the outline slot goes through DagiOutline.applyBoundary with the Area layer and the DAGI outline', () => {
  const f = liveFn('refreshLiveBoundary');
  assert.ok(/DagiOutline\.applyBoundary\(\{/.test(f), f);
  assert.ok(/areaLayer: selectedAreaLayer, areaPending: areaOutlinePending, outline: dagiOutline/.test(f), f);
  assert.ok(/DagiFilter\.polygonQuery\(\)/.test(f), f);
});

// ---------- the hash writer ----------

function loadDagi(hash, stored) {
  const storage = {};
  if (stored) storage['meshcore-dagi-filter'] = JSON.stringify(stored);
  const location = { hash };
  const ctx = {
    console, Promise, JSON, String, Number, Array, Object, encodeURIComponent, decodeURIComponent, URLSearchParams,
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = v; }, removeItem: (k) => { delete storage[k]; } },
    fetch: () => Promise.reject(new Error('offline')),
    document: {},
    setTimeout, clearTimeout,
  };
  ctx.window = { location, history: { state: null, replaceState(_s, _t, url) { location.hash = url; } } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/url-state.js', 'utf8'), ctx);
  ctx.window.URLState = ctx.URLState || ctx.window.URLState;
  vm.runInContext(fs.readFileSync(__dirname + '/public/dagi-filter.js', 'utf8'), ctx);
  return { DF: ctx.window.DagiFilter, location };
}

test('DagiFilter.writeHash: a saved selection goes into #/live, kiosk= and follow= kept', () => {
  const t = loadDagi('#/live?kiosk=1&follow=0123456789abcdef', { param: 'kommune', code: '0751' });
  assert.strictEqual(typeof t.DF.writeHash, 'function');
  t.DF.writeHash();
  const q = new URLSearchParams(t.location.hash.split('?')[1]);
  assert.strictEqual(t.location.hash.split('?')[0], '#/live');
  assert.strictEqual(q.get('kommune'), '0751');
  assert.strictEqual(q.get('kiosk'), '1');
  assert.strictEqual(q.get('follow'), '0123456789abcdef');
});

test('DagiFilter.writeHash: no selection takes the DAGI params out, the others stay', () => {
  const t = loadDagi('#/live?kiosk=1&postnr=8000&follow=ab');
  t.DF.writeHash();
  const q = new URLSearchParams(t.location.hash.split('?')[1]);
  assert.strictEqual(q.get('postnr'), null);
  assert.strictEqual(q.get('kiosk'), '1');
  assert.strictEqual(q.get('follow'), 'ab');
});

test('DagiFilter.writeHash: nothing to change leaves the link as written (commas, empty params)', () => {
  // #998 links carry tour=BBB,CCC and #883 ones an empty region=; a rebuild
  // through URLState would re-encode the one and drop the other.
  const kiosk = '#/live?kiosk=1&tour=BBB,CCC&every=60&theme=dark&region=';
  let t = loadDagi(kiosk);
  t.DF.writeHash();
  assert.strictEqual(t.location.hash, kiosk);
  const linked = '#/live?kiosk=1&tour=BBB,CCC&kommune=0751&region=';
  t = loadDagi(linked, { param: 'kommune', code: '0751' });
  t.DF.writeHash();
  assert.strictEqual(t.location.hash, linked);
});

// ---------- wiring ----------

test('live.js markup: #liveDagiFilter right after #liveAreaFilter, and the notice', () => {
  const area = LIVE.indexOf('<div id="liveAreaFilter"');
  const dagi = LIVE.indexOf('<div id="liveDagiFilter"');
  assert.ok(area > 0 && dagi > area, 'no #liveDagiFilter after #liveAreaFilter');
  assert.strictEqual(LIVE.slice(area, dagi).replace(/^<div id="liveAreaFilter"[^>]*><\/div>/, '').trim(), '',
    'something sits between the two controls');
  assert.ok(/id="liveScopeNotice"[^>]*class="dagi-notice[^"]*"[^>]*role="status"[^>]*hidden/.test(LIVE), 'no hidden status notice');
});

test('live.js destroy(): offChange and release for the DAGI control, the outline and the member sets', () => {
  const d = liveFn('destroy');
  assert.ok(/DagiFilter\.offChange\(dagiChangeHandler\)/.test(d), 'no offChange');
  assert.ok(/DagiFilter\.release\(document\.getElementById\('liveDagiFilter'\)\)/.test(d), 'no release');
  assert.ok(/dagiOutline\.clear\(\)/.test(d) && /dagiOutline = null/.test(d), 'the outline is not dropped');
  assert.ok(/memberScopes = null/.test(d), 'the member sets outlive the page');
});

// ---------- perf ----------

test('perf: the member check over 30,000 Live-shaped messages stays under 100 ms', async () => {
  const t = scopesCtx({ area: () => 'AARHUS', dagi: () => '&kommune=0751' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  const msgs = [];
  for (let i = 0; i < 30000; i++) {
    const r = i % 4;
    msgs.push([r === 3 ? grpTxt() : advert(r === 0 ? 'A1' : r === 1 ? 'A2' : 'X' + i)]);
  }
  const runs = [];
  let kept = 0;
  for (let r = 0; r < 7; r++) {
    kept = 0;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < msgs.length; i++) if (t.ctx.passesLiveMemberFilters(msgs[i])) kept++;
    runs.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  runs.sort((a, b) => a - b);
  assert.strictEqual(kept, 7500, 'kept ' + kept);
  console.log('    perf: 30,000 messages, median ' + runs[3].toFixed(2) + ' ms, max ' + runs[6].toFixed(2) + ' ms');
  assert.ok(runs[3] < 100, 'median ' + runs[3].toFixed(2) + ' ms');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
})();
