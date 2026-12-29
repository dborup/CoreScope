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
 *  - DagiFilter.writeHash(): the selection into the hash, the other
 *    params kept.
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
// #1055 M3: Live names its rule after the same text (From is the default).
const LIVE_FROM_TEXT = PACKETS_TEXT + ' Rule: From the area.';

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

// The notice (#1055 owner report): one short line (the rule, and the count
// for DAGI) whose title is the explanation, which "why?" opens below it.
function noticeCtx(o) {
  const el = { textContent: '', hidden: true };
  const parts = {
    liveScopeLine: { title: '' },
    liveScopeRule: { textContent: '' },
    liveScopeCount: { textContent: '' },
    liveScopeWhy: { textContent: '', hidden: true },
    liveScopeWhyBtn: {
      attrs: { 'aria-expanded': 'false' },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
    },
  };
  const chip = { textContent: '', hidden: true };
  const placeholder = { textContent: 'Waiting for packets…' };
  let hiddenCalls = 0;
  const ctx = {
    console, Promise,
    ScopeMemberFilter: loadScopeFilter(),
    AreaFilter: { getAreaParam: () => o.area || '' },
    document: {
      getElementById: (id) => (id === 'liveScopeNotice' ? el : id === 'liveMemberLoading' ? chip : parts[id] || null),
      querySelector: (q) => (q === '#liveFeed .live-feed-empty' ? placeholder : null),
    },
    liveNoticeGeneration: 0,
    memberScopes: o.scopes || null,
    areaRule: 'from', // #1055 M3: Live's default rule
    kiosk: null, // #1327 review F4: renderMemberLoading also tells a kiosk
  };
  ctx.window = ctx;
  if (o.dagi !== undefined) {
    ctx.DagiFilter = {
      queryString: () => o.dagi,
      hiddenCount: () => { hiddenCalls++; return Promise.resolve(o.hidden || 0); },
      hiddenNotice: (n) => (n > 0 ? n + ' nodes have no position.' : ''),
      hiddenShort: (n) => (n > 0 ? n + ' nodes not on map' : ''),
    };
  }
  vm.createContext(ctx);
  // renderLiveScopeNotice's slice runs on to renderMemberLoading, so it
  // declares the FEED_* texts and memberLoadingText that sit between them.
  vm.runInContext(liveFn('liveScopeSelection') + liveFn('liveMemberScopesReady') + liveFn('renderLiveScopeNotice') +
    liveFn('renderMemberLoading') + liveFn('feedEmptyText') + liveFn('syncKioskLoading') + liveFn('setLiveScopeWhyOpen') +
    liveFn('renderAreaRule') + liveFn('revealLiveScopeAfterPick'), ctx);
  return {
    ctx, el, chip, placeholder, hiddenCalls: () => hiddenCalls,
    why: parts.liveScopeWhy, line: parts.liveScopeLine, rule: parts.liveScopeRule, count: parts.liveScopeCount,
    whyBtn: parts.liveScopeWhyBtn,
  };
}

test('Live notice: hidden with no selection', async () => {
  const t = noticeCtx({ dagi: '' });
  t.el.hidden = false; t.why.textContent = 'old'; t.rule.textContent = 'old'; t.count.textContent = 'old';
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.el.hidden, true);
  assert.strictEqual(t.why.textContent, '');
  assert.strictEqual(t.rule.textContent, '');
  assert.strictEqual(t.count.textContent, '');
  assert.strictEqual(t.hiddenCalls(), 0, 'no hidden-count request without DAGI');
});

test('Live notice: Area on the feed (decision 1) shows the Area text', async () => {
  const t = noticeCtx({ area: 'AARHUS' });
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.el.hidden, false);
  assert.match(t.why.textContent, /^Area filter: only adverts are shown/);
  assert.strictEqual(t.rule.textContent, 'From the area: adverts only');
  assert.strictEqual(t.count.textContent, '', 'no DAGI, no count');
  assert.strictEqual(t.line.title, t.why.textContent);
});

test('Live notice: a checked DAGI code shows the Packets text (and its rule, #1055 M3) plus the hidden count', async () => {
  const t = noticeCtx({ dagi: '&kommune=0751', hidden: 4 });
  t.ctx.renderLiveScopeNotice();
  assert.strictEqual(t.why.textContent, LIVE_FROM_TEXT, 'the text shows before the count answers');
  assert.strictEqual(t.rule.textContent, 'From the area: adverts only');
  assert.strictEqual(t.count.textContent, '');
  await settle();
  assert.strictEqual(t.why.textContent, LIVE_FROM_TEXT + ' 4 nodes have no position.');
  assert.strictEqual(t.line.title, t.why.textContent, 'the explanation is the line\'s title');
  assert.strictEqual(t.rule.textContent, 'From the area: adverts only');
  assert.strictEqual(t.count.textContent, '4 nodes not on map');
  assert.strictEqual(t.el.hidden, false);
});

test('Live notice: a late hidden count of an older selection does not come back', async () => {
  const t = noticeCtx({ dagi: '&kommune=0751', hidden: 4 });
  t.ctx.renderLiveScopeNotice();
  t.ctx.DagiFilter.queryString = () => '';
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.el.hidden, true);
  assert.strictEqual(t.why.textContent, '');
  assert.strictEqual(t.count.textContent, '', 'the late count came back');
});

test('Live notice: a cleared filter closes the explanation, a new pick shows the line alone (#1092 review F5)', async () => {
  const t = noticeCtx({ dagi: '&kommune=0751', hidden: 4 });
  t.ctx.renderLiveScopeNotice();
  await settle();
  t.ctx.setLiveScopeWhyOpen(true);
  assert.strictEqual(t.whyBtn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(t.why.hidden, false);
  t.ctx.renderLiveScopeNotice(); // the same selection again (a count, a rule)
  await settle();
  assert.strictEqual(t.why.hidden, false, 'an open explanation closed while the filter stayed on');
  t.ctx.DagiFilter.queryString = () => '';
  t.ctx.renderLiveScopeNotice(); // the clear
  assert.strictEqual(t.el.hidden, true);
  assert.strictEqual(t.whyBtn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(t.why.hidden, true);
  t.ctx.DagiFilter.queryString = () => '&kommune=0751';
  t.ctx.renderLiveScopeNotice(); // the next pick
  await settle();
  assert.strictEqual(t.el.hidden, false);
  assert.strictEqual(t.whyBtn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(t.why.hidden, true, 'the explanation came back open');
});

test('Live: a pick asks the fit tracker to show the selector and notice, only with a filter on (#1092 review F2)', () => {
  const t = noticeCtx({ dagi: '' });
  let asked = 0;
  t.ctx._controlsRevealScope = () => { asked++; };
  t.ctx.revealLiveScopeAfterPick();
  assert.strictEqual(asked, 0, 'a clear scrolled the panel');
  t.ctx.DagiFilter.queryString = () => '&kommune=0751';
  t.ctx.revealLiveScopeAfterPick();
  assert.strictEqual(asked, 1);
  t.ctx._controlsRevealScope = null; // the page was left
  t.ctx.revealLiveScopeAfterPick();
  const a = noticeCtx({ area: 'AARHUS' });
  a.ctx._controlsRevealScope = () => { asked++; };
  a.ctx.revealLiveScopeAfterPick();
  assert.strictEqual(asked, 2);
  for (const handler of [/AreaFilter\.onChange\(function \(\) \{[^}]*renderLiveScopeNotice\(\);\s*revealLiveScopeAfterPick\(\);/,
    /DagiFilter\.onChange\(function \(\) \{[^}]*renderLiveScopeNotice\(\);\s*revealLiveScopeAfterPick\(\);/]) {
    assert.ok(handler.test(LIVE), 'a pick handler does not ask: ' + handler);
  }
});

test('scrollTopToShow: just enough down or up; a target taller than the box shows its top (#1092 review F2)', () => {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(liveFn('scrollTopToShow'), ctx);
  const f = ctx.scrollTopToShow;
  // A box showing [100, 300] scrolled by 50.
  assert.strictEqual(f(50, 100, 300, 150, 250), 50, 'in view: no scroll');
  assert.strictEqual(f(50, 100, 300, 280, 340), 90, 'below the fold: down by 40');
  assert.strictEqual(f(50, 100, 300, 70, 120), 20, 'above: up by 30');
  assert.strictEqual(f(50, 100, 300, 250, 600), 200, 'taller than the box: its top at the top');
  assert.strictEqual(f(0, 100, 300, 100, 300), 0, 'exactly the box');
});

test('advertsOnlyNotice: loading says no packet is shown yet (review F1)', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyNotice({ dagi: true, loading: true }),
    'Danish-area filter: loading the member nodes; no packet is shown until they load.');
  assert.strictEqual(S.advertsOnlyNotice({ area: true, dagi: true, loading: true }),
    'Area and Danish-area filters: loading the member nodes; no packet is shown until they load.');
  assert.strictEqual(S.advertsOnlyNotice({ loading: true }), '', 'no filter, no notice');
});

test('advertsOnlyNotice: an Area with no member says it filters nothing (review F3)', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyNotice({ area: true, areaEmpty: true }),
    'Area filter: no node with a position lies in the selected area, so it does not filter the feed.');
  assert.strictEqual(S.advertsOnlyNotice({ area: true, dagi: true, areaEmpty: true }), PACKETS_TEXT,
    'with DAGI only DAGI still filters');
  assert.strictEqual(S.advertsOnlyNotice({ dagi: true, areaEmpty: true }), PACKETS_TEXT, 'areaEmpty without an Area is ignored');
});

test('advertsOnlyShort: the one-line rule for each state, named after the area rule (#1055 owner report, M3)', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyShort({ dagi: true }), 'From the area: adverts only', 'From unless a rule is given');
  assert.strictEqual(S.advertsOnlyShort({ area: true, rule: 'from' }), 'From the area: adverts only');
  assert.strictEqual(S.advertsOnlyShort({ area: true, dagi: true, rule: 'from' }), 'From the area: adverts only');
  assert.strictEqual(S.advertsOnlyShort({ dagi: true, rule: 'touches' }), 'Touches the area: any type');
  assert.strictEqual(S.advertsOnlyShort({ dagi: true, rule: 'bogus' }), 'From the area: adverts only');
  assert.strictEqual(S.advertsOnlyShort({ dagi: true, loading: true }), 'From the area: loading member nodes…');
  assert.strictEqual(S.advertsOnlyShort({ dagi: true, loading: true, rule: 'touches' }), 'Touches the area: loading member nodes…');
  assert.strictEqual(S.advertsOnlyShort({ area: true, areaEmpty: true, rule: 'touches' }), 'Empty area: not filtering');
  assert.strictEqual(S.advertsOnlyShort({ area: true, areaEmpty: true, loading: true }), 'From the area: loading member nodes…', 'loading first, as the notice');
  assert.strictEqual(S.advertsOnlyShort({ area: true, dagi: true, areaEmpty: true }), 'From the area: adverts only', 'DAGI still filters');
  assert.strictEqual(S.advertsOnlyShort({ loading: true }), '');
  assert.strictEqual(S.advertsOnlyShort({}), '');
  assert.strictEqual(S.advertsOnlyShort(null), '');
});

test('advertsOnlyShort and advertsOnlyNotice agree on when there is a notice', () => {
  const S = loadScopeFilter();
  for (const area of [false, true]) for (const dagi of [false, true]) for (const loading of [false, true]) for (const areaEmpty of [false, true]) for (const rule of ['from', 'touches']) {
    const sel = { area, dagi, loading, areaEmpty, rule };
    assert.strictEqual(!!S.advertsOnlyShort(sel), !!S.advertsOnlyNotice(sel), JSON.stringify(sel));
  }
});

test('DagiFilter.hiddenShort: the count for the one-line notice', () => {
  const D = loadDagi('#/live').DF;
  assert.strictEqual(D.hiddenShort(18), '18 nodes not on map');
  assert.strictEqual(D.hiddenShort(1), '1 node not on map');
  assert.strictEqual(D.hiddenShort(0), '');
  assert.strictEqual(D.hiddenShort('x'), '');
});

test('Live notice: loading while a set is not loaded, the Area text once it is', async () => {
  let ready = false;
  const scopes = { areaReady: () => ready, dagiReady: () => true, areaEmpty: () => false };
  const t = noticeCtx({ area: 'AARHUS', scopes });
  t.ctx.renderLiveScopeNotice();
  assert.match(t.why.textContent, /^Area filter: loading the member nodes/);
  assert.strictEqual(t.rule.textContent, 'From the area: loading member nodes…');
  ready = true;
  t.ctx.renderLiveScopeNotice();
  assert.match(t.why.textContent, /^Area filter: only adverts are shown/);
  assert.strictEqual(t.rule.textContent, 'From the area: adverts only');
});

test('N2: while a set loads, the chip under the header and the feed placeholder say so; once loaded they go back', async () => {
  const S = loadScopeFilter();
  const scopes = { areaReady: () => false, dagiReady: () => true, areaEmpty: () => false };
  const t = noticeCtx({ area: 'AARHUS', scopes });
  t.ctx.renderLiveScopeNotice();
  await settle();
  const loadingText = S.advertsOnlyNotice({ area: true, loading: true });
  assert.strictEqual(t.chip.hidden, false, 'no loading chip');
  assert.strictEqual(t.chip.textContent, loadingText);
  assert.strictEqual(t.placeholder.textContent, 'Loading the area\u2019s member nodes…');
  scopes.areaReady = () => true;
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.chip.hidden, true, 'the chip outlived the load');
  assert.strictEqual(t.chip.textContent, '');
  assert.strictEqual(t.placeholder.textContent, 'Waiting for packets…');
});

test('N2: no selection shows no chip, even with no set (loading is false then)', async () => {
  const t = noticeCtx({ dagi: '' });
  t.ctx.renderLiveScopeNotice();
  await settle();
  assert.strictEqual(t.chip.hidden, true);
  assert.strictEqual(t.placeholder.textContent, 'Waiting for packets…');
});

test('N2 markup and CSS: the chip is a hidden status in #liveHeader, absolute, and steps aside for the open panel', () => {
  const header = LIVE.slice(LIVE.indexOf('id="liveHeader"'), LIVE.indexOf('</div><!-- /#liveHeader -->'));
  assert.ok(/<div id="liveMemberLoading" class="live-member-loading" role="status" hidden><\/div>\s*$/.test(header), 'no chip at the end of #liveHeader');
  const css = fs.readFileSync(__dirname + '/public/live.css', 'utf8');
  const rule = css.slice(css.indexOf('.live-member-loading {'), css.indexOf('}', css.indexOf('.live-member-loading {')));
  assert.ok(/position: absolute;/.test(rule), 'the chip takes room in the header (layout shift)');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(rule), 'a hard-coded colour');
  assert.ok(/\.live-header:has\(\.live-controls\.is-expanded\) \.live-member-loading \{ display: none; \}/.test(css), 'the chip shows beside the open panel notice');
  assert.ok(/rebuildFeedList[\s\S]*_ph\.textContent = feedEmptyText\(\);/.test(LIVE), 'a rebuilt placeholder forgets the loading text');
});

test('N6: Live inits the DAGI control without Share (#1030 M3 links land on #/map)', () => {
  assert.ok(/DagiFilter\.init\(document\.getElementById\('liveDagiFilter'\), \{ share: false \}\)/.test(liveFn('initLiveDagi')));
});

test('Live notice: an Area with no member says it does not filter the feed (F3)', async () => {
  const scopes = { areaReady: () => true, dagiReady: () => true, areaEmpty: () => true };
  const t = noticeCtx({ area: 'EMPTY', scopes });
  t.ctx.renderLiveScopeNotice();
  assert.strictEqual(t.why.textContent, 'Area filter: no node with a position lies in the selected area, so it does not filter the feed.');
  assert.strictEqual(t.rule.textContent, 'Empty area: not filtering');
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
      if (o.fail && o.fail(requests.length, q)) return Promise.reject(new Error('HTTP 500'));
      const members = /kommune=0751/.test(q) ? ['A1', 'A2'] : /area=AARHUS/.test(q) ? ['A1', 'A3'] : [];
      return Promise.resolve({ nodes: members.map((pk) => ({ public_key: pk })) });
    },
    memberScopes: null,
    memberRetryTimer: null,
    memberRetryDelay: 0,
    memberSelectionKey: null,
    memberLoadingText: '',
    areaRule: 'from', // #1055 M3: Live's default rule
    liveTimeouts: new Set(),
    listeners: [],
    addEventListener(type, fn) { ctx.listeners.push(['add', type, fn]); },
    removeEventListener(type, fn) { ctx.listeners.push(['remove', type, fn]); },
    renders: 0,
    renderLiveScopeNotice() { ctx.renders++; },
  };
  // A fake clock for liveLater: timers fire only when the test says so.
  const timers = [];
  ctx.liveLater = (fn, ms) => { const id = { fn, ms }; timers.push(id); ctx.liveTimeouts.add(id); return id; };
  ctx.clearTimeout = (id) => { const i = timers.indexOf(id); if (i >= 0) timers.splice(i, 1); };
  ctx.window = ctx;
  vm.createContext(ctx);
  // The real backoff bounds from live.js.
  vm.runInContext((LIVE.match(/\n  const MEMBER_RETRY_MIN_MS = \d+;\n  const MEMBER_RETRY_MAX_MS = \d+;/) || [''])[0].replace(/const /g, 'var '), ctx);
  vm.runInContext(liveFn('syncLiveMemberScopes') + liveFn('scheduleMemberRetry') + liveFn('liveMemberScopesReady') +
    liveFn('resetMemberRetry') + liveFn('onLiveMemberWsOpen') + liveFn('releaseLiveMemberScopes') +
    liveFn('passesLiveMemberFilters'), ctx);
  return {
    ctx, requests, timers,
    async fire() {
      const t = timers.shift();
      assert.ok(t, 'no retry timer is pending');
      ctx.liveTimeouts.delete(t);
      t.fn();
      await settle();
      return t.ms;
    },
  };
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

// ---------- a failed member set is retried (review F1) ----------

test('F1: the first member request fails, the retry loads it and the feed fills', async () => {
  const t = scopesCtx({ area: () => '', dagi: () => '&kommune=0751', fail: (n) => n === 1 });
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.requests.length, 1);
  assert.strictEqual(t.ctx.liveMemberScopesReady(), false);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A1')]), false, 'a packet passed unchecked');
  assert.strictEqual(t.timers.length, 1, 'no retry was scheduled after the failure');
  assert.strictEqual(t.timers[0].ms, t.ctx.MEMBER_RETRY_MIN_MS);
  assert.ok(t.ctx.renders >= 1, 'the notice was not re-rendered after the load settled');
  await t.fire();
  assert.strictEqual(t.requests.length, 2);
  assert.strictEqual(t.ctx.liveMemberScopesReady(), true);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A1')]), true, 'the member did not pass after the retry');
  assert.strictEqual(t.ctx.passesLiveMemberFilters([advert('A3')]), false);
  assert.strictEqual(t.timers.length, 0, 'a timer outlived the load');
  assert.strictEqual(t.ctx.memberRetryDelay, 0, 'the backoff was not reset');
});

test('F1: the backoff doubles to its cap, one timer at a time; a sync in between costs nothing extra', async () => {
  const t = scopesCtx({ area: () => 'AARHUS', dagi: () => '', fail: () => true });
  t.ctx.syncLiveMemberScopes();
  await settle();
  const delays = [];
  for (let i = 0; i < 8; i++) {
    // loadNodes / a WS open sync again while a retry is pending.
    t.ctx.syncLiveMemberScopes();
    await settle();
    assert.strictEqual(t.timers.length, 1, 'more than one retry timer');
    delays.push(await t.fire());
  }
  assert.deepStrictEqual(delays, [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  // Each sync and each timer made exactly one request.
  assert.strictEqual(t.requests.length, 1 + 8 * 2);
});

test('F1: loadNodes syncs the member sets after the DAGI check (a node reload retries a failed set)', () => {
  const f = LIVE.slice(LIVE.indexOf('  async function loadNodesOnce('), LIVE.indexOf('  async function loadNodesOnce(') + 1500);
  const ready = f.indexOf('await DagiFilter.ready()');
  const sync = f.indexOf('syncLiveMemberScopes()');
  const dqs = f.indexOf("const dqs = ");
  assert.ok(ready > 0 && sync > ready && dqs > sync, 'loadNodes does not sync after DagiFilter.ready()');
});

test('F1/N3: a WS (re)open asks again at once for a failed set, and for nothing once it has loaded', async () => {
  let failing = true;
  const t = scopesCtx({ area: () => '', dagi: () => '&kommune=0751', fail: () => failing });
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.requests.length, 1);
  t.ctx.onLiveMemberWsOpen();
  await settle();
  assert.strictEqual(t.requests.length, 2, 'a WS open did not retry the failed set');
  failing = false;
  t.ctx.onLiveMemberWsOpen();
  await settle();
  assert.strictEqual(t.requests.length, 3);
  assert.strictEqual(t.ctx.liveMemberScopesReady(), true);
  t.ctx.onLiveMemberWsOpen();
  await settle();
  assert.strictEqual(t.requests.length, 3, 'a WS open on a loaded set asked again');
});

test('F1: init adds the named ws-open handler; destroy() goes through releaseLiveMemberScopes', () => {
  const init = LIVE.slice(LIVE.indexOf('    initLiveDagi(generation);'), LIVE.indexOf('    initMoments(generation);'));
  assert.ok(/window\.addEventListener\('corescope:ws-open', onLiveMemberWsOpen\)/.test(init), init);
  assert.ok(/releaseLiveMemberScopes\(\);/.test(liveFn('destroy')), 'destroy() does not release the member sets');
});

test('N3: release (destroy) clears the timer and its handle, the backoff and the listener; a return with a failing set retries again', async () => {
  const t = scopesCtx({ area: () => '', dagi: () => '&kommune=0751', fail: () => true });
  t.ctx.syncLiveMemberScopes();
  await settle();
  await t.fire();
  assert.strictEqual(t.timers.length, 1);
  assert.strictEqual(t.timers[0].ms, 4000);
  t.ctx.releaseLiveMemberScopes();
  assert.strictEqual(t.ctx.memberScopes, null);
  assert.strictEqual(t.timers.length, 0, 'the retry timer outlives the page');
  assert.strictEqual(t.ctx.memberRetryTimer, null, 'a stale timer handle outlives the page');
  assert.strictEqual(t.ctx.memberRetryDelay, 0, 'the backoff outlives the page');
  const removed = t.ctx.listeners.filter((l) => l[0] === 'remove' && l[1] === 'corescope:ws-open' && l[2] === t.ctx.onLiveMemberWsOpen);
  assert.strictEqual(removed.length, 1, 'the ws-open listener outlives the page');
  // Back on Live, the set still fails: one retry, from the start of the backoff.
  const before = t.requests.length;
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.requests.length, before + 1);
  assert.strictEqual(t.timers.length, 1, 'no retry after a return to Live');
  assert.strictEqual(t.timers[0].ms, 2000);
});

test('N5: a new selection starts the backoff again at 2 s, with one timer', async () => {
  let dagi = '';
  const t = scopesCtx({ area: () => 'AARHUS', dagi: () => dagi, fail: () => true });
  t.ctx.syncLiveMemberScopes();
  await settle();
  for (let i = 0; i < 6; i++) await t.fire();
  assert.strictEqual(t.timers.length, 1);
  assert.strictEqual(t.timers[0].ms, 60000, 'the backoff did not reach its cap');
  dagi = '&kommune=0751';
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.timers.length, 1, 'more than one retry timer');
  assert.strictEqual(t.timers[0].ms, 2000, 'a new pick waited for the old backoff');
  // The same selection again keeps its backoff going.
  await t.fire();
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.timers.length, 1);
  assert.strictEqual(t.timers[0].ms, 4000);
});

// ---------- renderPacketTree's rule order ----------

function treeCtx(o) {
  const calls = [];
  const STOP = new Error('stop');
  const ctx = {
    console, Object, Date,
    multibyteOnly: false, showOnlyFavorites: false, nodeFilterKeys: [],
    packetCount: 0, pktTimestamps: [],
    // #1040 M2: an area kiosk's packet window, when the test gives one.
    kioskAreaRate: o.areaRate ? { add: (t) => { calls.push('areaRate'); o.areaRate.push(t); } } : null,
    PAYLOAD_ICONS: {}, TYPE_COLORS: {},
    document: { getElementById: () => null },
    isScopedHidden: () => false,
    // #1232 "My packets": off.
    noteAdvertNames: () => {}, mineMatchFor: () => null, mineActive: () => false,
    observerIataMap: {},
    packetMatchesRegion: () => { calls.push('region'); return o.region; },
    passesLiveMemberFilters: (pk) => {
      calls.push('member:' + pk[0].hash);
      return typeof o.member === 'function' ? o.member(pk) : o.member;
    },
    // A replay never arms a follow, so it stops at the next step instead.
    scopeColorFor: (_p, live) => { calls.push('scopeColor'); if (!live) throw STOP; return null; },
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
    run(packets, isReplay) {
      try { ctx.renderPacketTree(packets, !!isReplay); } catch (e) { if (e !== STOP) throw e; }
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

test('#1040 M2: an area kiosk counts a packet only once the member sets pass it, and never a replay', () => {
  const dropped = [], passed = [], replay = [];
  assert.deepStrictEqual(treeCtx({ region: true, member: false, areaRate: dropped }).run(pkt()), ['region', 'member:hA1']);
  assert.deepStrictEqual(dropped, []);
  assert.deepStrictEqual(treeCtx({ region: true, member: true, areaRate: passed }).run(pkt()),
    ['region', 'member:hA1', 'areaRate', 'scopeColor', 'follow']);
  assert.strictEqual(passed.length, 1);
  assert.deepStrictEqual(treeCtx({ region: true, member: true, areaRate: replay, regionSel: [] }).run(pkt(), true), ['member:hA1', 'scopeColor']);
  assert.deepStrictEqual(replay, []);
});

test('rule order: with no region selected the member sets still apply', () => {
  assert.deepStrictEqual(treeCtx({ region: true, member: false, regionSel: [] }).run(pkt()), ['member:hA1']);
});

// ---------- replays (review F2) ----------
// Both replays call renderPacketTree(packets, true): the Packets -> Live one
// (sessionStorage 'replay-packet', init) and the feed card's "↻ Replay".

test('F2: live.js replays go through renderPacketTree(…, true)', () => {
  const init = LIVE.slice(LIVE.indexOf("const replayData = sessionStorage.getItem('replay-packet');"));
  assert.ok(/renderPacketTree\(packets, true\)/.test(init.slice(0, 1500)), 'the Packets replay no longer renders as a replay');
  const card = liveFn('showFeedCard');
  assert.ok(/fdc-replay[\s\S]*renderPacketTree\(replayPkts, true\)/.test(card), 'the feed card replay no longer renders as a replay');
});

test('F2: a replay of a non-member packet is dropped, a member one passes (real member sets)', async () => {
  const s = scopesCtx({ area: () => '', dagi: () => '&kommune=0751' });
  s.ctx.syncLiveMemberScopes();
  await settle();
  const member = (pk) => s.ctx.passesLiveMemberFilters(pk);
  // A Packets -> Live replay is row-shaped (decoded_json) or Live-shaped.
  const rowNon = { hash: 'hrow', decoded_json: '{"type":"ADVERT","public_key":"ZZ"}' };
  const rowIn = { hash: 'hrin', decoded_json: '{"type":"ADVERT","public_key":"A2"}' };
  assert.deepStrictEqual(treeCtx({ region: true, member, regionSel: [] }).run([advert('ZZ')], true), ['member:hZZ']);
  assert.deepStrictEqual(treeCtx({ region: true, member, regionSel: [] }).run([grpTxt()], true), ['member:hg']);
  assert.deepStrictEqual(treeCtx({ region: true, member, regionSel: [] }).run([rowNon], true), ['member:hrow']);
  assert.deepStrictEqual(treeCtx({ region: true, member, regionSel: [] }).run([advert('A1')], true), ['member:hA1', 'scopeColor']);
  assert.deepStrictEqual(treeCtx({ region: true, member, regionSel: [] }).run([rowIn], true), ['member:hrin', 'scopeColor']);
});

test('F1: rebuildFeedList (theme refresh, feed toggles) applies the member sets through newestFeedGroups', () => {
  const f = liveFn('rebuildFeedList');
  const call = f.slice(f.indexOf('newestFeedGroups(VCR.buffer, 25, function (group) {'));
  assert.ok(call.length < f.length, 'rebuildFeedList does not take its groups from newestFeedGroups');
  assert.ok(/return passesLiveMemberFilters\(group\.packets\);/.test(call.slice(0, 700)),
    'a rebuilt feed shows packets the member sets drop');
});

function groupsCtx() {
  const ctx = { Map };
  vm.createContext(ctx);
  vm.runInContext(liveFn('newestFeedGroups'), ctx);
  return ctx.newestFeedGroups;
}
const entry = (hash, ts, pk) => ({ ts, pkt: { hash, pk } });

test('N4: newestFeedGroups filters before the cap: newer non-members leave the older members in', () => {
  const newest = groupsCtx();
  const buf = [];
  for (let i = 0; i < 5; i++) buf.push(entry('m' + i, 100 + i, 'A1'));
  for (let i = 0; i < 30; i++) buf.push(entry('n' + i, 200 + i, 'ZZ'));
  const got = newest(buf, 25, (g) => g.latestPkt.pk === 'A1');
  assert.deepStrictEqual(Array.from(got, (g) => g.hash), ['m4', 'm3', 'm2', 'm1', 'm0']);
});

test('N4: newestFeedGroups takes the newest `limit` kept groups and groups observations by hash', () => {
  const newest = groupsCtx();
  const buf = [];
  for (let i = 0; i < 40; i++) buf.push(entry('m' + i, i, 'A1'));
  buf.push(entry('m3', 99, 'A1')); // a later observation of m3 makes it the newest
  const got = newest(buf, 25, () => true);
  assert.strictEqual(got.length, 25);
  assert.strictEqual(got[0].hash, 'm3');
  assert.strictEqual(got[0].count, 2);
  assert.strictEqual(got[0].latestTs, 99);
  assert.strictEqual(got[1].hash, 'm39');
  assert.strictEqual(got[24].hash, 'm16');
});

// ---------- the map's nodes ----------

test('loadNodes: the Live map waits for DAGI and sends DagiFilter.queryString() beside the area', async () => {
  const start = LIVE.indexOf('  function loadNodes('); // the wrapper, then loadNodesOnce (#1903)
  const end = LIVE.indexOf('  // #984 — the neighbor-graph (hop affinity) poller', start);
  const queries = [];
  let ready = 0;
  const ctx = {
    liveGeneration: 1, loadNodesSeq: 0, console, Date,
    AreaFilter: { areaQueryString: () => '&area=AARHUS' },
    nodesLayer: { clearLayers() {} }, nodeMarkers: {}, nodeData: {},
    fetchAllNodes: (q) => { queries.push(q); return Promise.resolve({ nodes: [] }); },
    document: { getElementById: () => null },
    addNodeMarker() {}, startAffinityRefresh() {}, applyHeardFilter() {},
  };
  ctx.window = ctx;
  ctx.DagiFilter = { ready: () => { ready++; return Promise.resolve(); }, queryString: () => '&kommune=0751' };
  ctx.syncLiveMemberScopes = () => { ctx.synced = (ctx.synced || 0) + 1; return Promise.resolve(); };
  vm.createContext(ctx);
  vm.runInContext(LIVE.slice(start, end), ctx);
  await ctx.loadNodes();
  assert.strictEqual(ready, 1, 'loadNodes did not wait for the DAGI check');
  assert.strictEqual(ctx.synced, 1, 'loadNodes did not sync the member sets (F1 retry)');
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

// #1040 M1: a kiosk link gets no saved selection (test-1040-kiosk-area.js).
test('DagiFilter.writeHash: a saved selection goes into #/live, follow= and heard= kept', () => {
  const t = loadDagi('#/live?follow=0123456789abcdef&heard=24h', { param: 'kommune', code: '0751' });
  assert.strictEqual(typeof t.DF.writeHash, 'function');
  t.DF.writeHash();
  const q = new URLSearchParams(t.location.hash.split('?')[1]);
  assert.strictEqual(t.location.hash.split('?')[0], '#/live');
  assert.strictEqual(q.get('kommune'), '0751');
  assert.strictEqual(q.get('heard'), '24h');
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
  // Only the opening of its row with the area rule (#1087 review N2).
  assert.strictEqual(LIVE.slice(area, dagi).replace(/^<div id="liveAreaFilter"[^>]*><\/div>/, '')
    .replace(/<!--[\s\S]*?-->/g, '').trim(), '<div class="live-dagi-rule">',
    'something sits between the two controls');
  assert.ok(/id="liveScopeNotice"[^>]*class="dagi-notice[^"]*"[^>]*role="status"[^>]*hidden/.test(LIVE), 'no hidden status notice');
});

test('live.js markup and CSS: the line and "why?" share one row that never wraps; the explanation is its own row (#1092 review F1)', () => {
  const at = LIVE.indexOf('<div id="liveScopeNotice"');
  const notice = LIVE.slice(at, LIVE.indexOf('</div>', at));
  assert.ok(/<span class="live-scope-notice-head"><span id="liveScopeLine" class="live-scope-notice-line">[\s\S]*?<\/span><\/span><button [^>]*id="liveScopeWhyBtn"[^>]*>why\?<\/button><\/span>\s*<span id="liveScopeWhy"/.test(notice), notice);
  const css = fs.readFileSync(__dirname + '/public/live.css', 'utf8');
  const rule = (sel) => { const i = css.indexOf('\n' + sel + ' {'); assert.ok(i >= 0, 'no rule ' + sel); return css.slice(i, css.indexOf('}', i)); };
  const head = rule('.live-scope-notice-head');
  assert.ok(/display: flex;/.test(head) && /flex-wrap: nowrap;/.test(head) && /min-width: 0;/.test(head), head);
  const line = rule('.live-scope-notice-line');
  assert.ok(/min-width: 0;/.test(line) && /overflow: hidden;/.test(line) && /text-overflow: ellipsis;/.test(line) && /white-space: nowrap;/.test(line), line);
  const btn = rule('.live-scope-notice-why-btn');
  assert.ok(/flex: none;/.test(btn) && /white-space: nowrap;/.test(btn), btn);
  assert.ok(!/flex-wrap: wrap/.test(rule('.live-controls-body .live-scope-notice')), 'the notice wraps "why?" again');
});

test('live.css: "why?" has the 48 px hit area of the panel\'s other controls on a touch screen, unclipped (#1092 review F4)', () => {
  const css = fs.readFileSync(__dirname + '/public/live.css', 'utf8');
  const coarse = css.split('@media (pointer: coarse) {').slice(1).map(b => b.slice(0, b.indexOf('\n}\n'))).join('\n');
  const at = coarse.indexOf('.live-scope-notice-why-btn::after {');
  assert.ok(at >= 0, coarse);
  const after = coarse.slice(at, coarse.indexOf('}', at));
  assert.ok(/width: max\(100%, 48px\);/.test(after) && /height: 48px;/.test(after), after);
  assert.ok(/right: 0;/.test(after), 'the hit area reaches past the notice into the next control: ' + after);
  assert.ok(/\.live-area-rule button,\s*\.live-controls-body \.live-dagi-filter-container :is\(\.dagi-trigger, \.dagi-clear\) \{ z-index: 1; \}/.test(coarse),
    'the DAGI row\'s controls do not stay above the hit area');
  assert.ok(/\.live-controls\.is-expanded \.live-toggles\.live-scope-toggles \{ overflow: visible; \}/.test(css), 'the scope row clips the hit area');
});

test('live.js destroy(): offChange and release for the DAGI control, the outline and the member sets', () => {
  const d = liveFn('destroy');
  assert.ok(/DagiFilter\.offChange\(dagiChangeHandler\)/.test(d), 'no offChange');
  assert.ok(/DagiFilter\.release\(document\.getElementById\('liveDagiFilter'\)\)/.test(d), 'no release');
  assert.ok(/dagiOutline\.clear\(\)/.test(d) && /dagiOutline = null/.test(d), 'the outline is not dropped');
  assert.ok(/releaseLiveMemberScopes\(\);/.test(d) && /memberScopes = null;/.test(liveFn('releaseLiveMemberScopes')), 'the member sets outlive the page');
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
