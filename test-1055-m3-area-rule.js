/* #1055 M3: unit tests for the "Touches the area" rule on Live.
 *
 * The real code runs in vm contexts: scope-member-filter.js whole, and the
 * Live functions sliced out of live.js (passesLiveMemberFilters,
 * syncLiveMemberScopes, setLiveAreaRule, renderAreaRule, liveScopeSelection,
 * renderLiveScopeNotice), with their collaborators faked.
 *
 *  - The rule: "From the area" (the ADVERT sender is a member, the Packets
 *    rule) and "Touches the area" (the sender, any resolved_path hop or the
 *    observer is a member), for every packet type; null resolved_path and
 *    unknown (null) hops; a group of observations.
 *  - The hash: areaRule=touches|from, absent = from, kiosk absent = touches;
 *    what a switch writes.
 *  - Switching the rule asks the server for nothing (the sets stay).
 *  - The notice names the active rule; Packets' text is unchanged.
 *  - Packets keeps the sender rule (createScopes with no setRule).
 *  - Perf: the touches rule over 30,000 Live-shaped messages with long paths.
 *
 * Usage: node test-1055-m3-area-rule.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const LIVE = fs.readFileSync(__dirname + '/public/live.js', 'utf8');
const PACKETS = fs.readFileSync(__dirname + '/public/packets.js', 'utf8');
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
  const next = /\n  (?:async )?function \w+\(|\n  \/\/ ===|\n  window\._live|\n  \/\/ [^\n]*\n  (?:let|const) /.exec(rest.slice(10));
  return (next ? rest.slice(0, next.index + 10) : rest) + '\n';
}

// One top-level one-line const of live.js, as a var for the vm context.
function liveConst(name) {
  const m = new RegExp('\\n  const ' + name + ' = [^\\n]*;\\n').exec(LIVE);
  assert.ok(m, 'live.js has no const ' + name);
  return m[0].replace('const ', 'var ');
}

function loadScopeFilter() {
  const ctx = { window: {}, Set, Promise, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/scope-member-filter.js', 'utf8'), ctx);
  return ctx.window.ScopeMemberFilter;
}

const FROM_TEXT = 'Danish-area filter: only adverts are shown, because other packets do not name their sender.';

// Live-shaped packets (store.go broadcastMap): a parsed decoded object,
// resolved_path (full keys, null for a hop not resolved), observer_id.
const pkt = (type, payload, rp, obs) => ({
  hash: 'h' + Math.random().toString(16).slice(2, 10),
  decoded: { header: { payloadTypeName: type }, payload: payload || {} },
  resolved_path: rp === undefined ? null : rp,
  observer_id: obs === undefined ? 'OBSX' : obs,
});
const advert = (pk, rp, obs) => pkt('ADVERT', { pubKey: pk }, rp, obs);
const grpTxt = (rp, obs) => pkt('GRP_TXT', { text: 'x' }, rp, obs);

// createScopes with a fake fetchAllNodes: kommune 0751 = a1, a2;
// area AARHUS = a1, a3; kommune 0999 = none.
function scopes() {
  const S = loadScopeFilter();
  const requests = [];
  const s = S.createScopes({
    fetchAllNodes: (q) => {
      requests.push(q);
      const m = /kommune=0751/.test(q) ? ['a1', 'a2'] : /area=AARHUS/.test(q) ? ['a1', 'a3'] : [];
      return Promise.resolve({ nodes: m.map((pk) => ({ public_key: pk })) });
    },
    keyOf: (p) => S.packetSender(p, (r) => { try { return JSON.parse(r.decoded_json); } catch (e) { return null; } }),
  });
  return { S, s, requests };
}

// ---------- the hash ----------

test('parseAreaRule: absent or unknown = From; touches and from as written', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.AREA_RULE_PARAM, 'areaRule');
  assert.strictEqual(S.parseAreaRule(null, false), 'from');
  assert.strictEqual(S.parseAreaRule('', false), 'from');
  assert.strictEqual(S.parseAreaRule('bogus', false), 'from');
  assert.strictEqual(S.parseAreaRule('touches', false), 'touches');
  assert.strictEqual(S.parseAreaRule('from', false), 'from');
});

test('parseAreaRule: kiosk (#1040) defaults to Touches unless the hash says from', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.parseAreaRule(null, true), 'touches');
  assert.strictEqual(S.parseAreaRule('', true), 'touches');
  assert.strictEqual(S.parseAreaRule('bogus', true), 'touches');
  assert.strictEqual(S.parseAreaRule('from', true), 'from');
  assert.strictEqual(S.parseAreaRule('touches', true), 'touches');
});

test('areaRuleParam: the hash carries the rule only when it is not the default', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.areaRuleParam('from', false), '');
  assert.strictEqual(S.areaRuleParam('touches', false), 'touches');
  assert.strictEqual(S.areaRuleParam('touches', true), '');
  assert.strictEqual(S.areaRuleParam('from', true), 'from');
});

// ---------- the touches rule ----------

test('touches: the sender, a resolved_path hop or the observer makes it pass; none does not', async () => {
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  s.setRule('touches');
  assert.strictEqual(s.rule(), 'touches');
  assert.strictEqual(s.accepts(advert('a1')), true, 'sender');
  assert.strictEqual(s.accepts(grpTxt(['zz', 'a2', 'yy'])), true, 'hop');
  assert.strictEqual(s.accepts(grpTxt(['zz'], 'a1')), true, 'observer');
  assert.strictEqual(s.accepts(grpTxt(['zz', 'yy'], 'OBSX')), false, 'none');
  assert.strictEqual(s.accepts(advert('b1', ['zz'], 'obsx')), false, 'a non-member advert that touches nothing');
});

test('touches: every packet type (not only adverts), as the sender rule cannot', async () => {
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  s.setRule('touches');
  for (const t of ['TXT_MSG', 'GRP_TXT', 'REQ', 'RESPONSE', 'ACK', 'PATH', 'TRACE']) {
    assert.strictEqual(s.accepts(pkt(t, {}, ['a1'])), true, t + ' with a member hop');
  }
});

test('touches: a null resolved_path, a non-array one and unknown (null) hops are skipped safely', async () => {
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  s.setRule('touches');
  assert.strictEqual(s.accepts(grpTxt(null)), false, 'null path, non-member observer');
  assert.strictEqual(s.accepts(grpTxt(null, 'a2')), true, 'null path, member observer');
  assert.strictEqual(s.accepts(grpTxt([null, null])), false, 'unknown hops only');
  assert.strictEqual(s.accepts(grpTxt([null, 'a1', null])), true, 'a known member among unknown hops');
  assert.strictEqual(s.accepts(grpTxt('["a1"]')), false, 'a JSON string is not read as hops');
  assert.strictEqual(s.accepts(grpTxt([42, {}, ''])), false, 'non-string hops');
  assert.strictEqual(s.accepts(grpTxt([], null)), false, 'no observer');
  assert.strictEqual(s.accepts(null), false);
});

test('touches: an observer id in capitals matches its lowercase node key (the server lowercases it too)', async () => {
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  s.setRule('touches');
  assert.strictEqual(s.accepts(grpTxt([], 'A1')), true);
});

test('from (the default): only a member ADVERT sender passes; a member hop or observer does not', async () => {
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  assert.strictEqual(s.rule(), 'from');
  assert.strictEqual(s.accepts(advert('a1')), true);
  assert.strictEqual(s.accepts(grpTxt(['a1'], 'a2')), false);
  s.setRule('touches');
  assert.strictEqual(s.accepts(grpTxt(['a1'])), true);
  s.setRule('from');
  assert.strictEqual(s.accepts(grpTxt(['a1'])), false, 'switching back keeps the touches rule');
  s.setRule('bogus');
  assert.strictEqual(s.rule(), 'from', 'an unknown rule is From');
});

test('switching the rule asks the server for nothing: the member sets stay', async () => {
  const { s, requests } = scopes();
  s.syncArea('AARHUS');
  s.syncDagi('&kommune=0751');
  await settle();
  assert.strictEqual(requests.length, 2);
  for (let i = 0; i < 5; i++) { s.setRule('touches'); s.setRule('from'); }
  s.syncArea('AARHUS');
  s.syncDagi('&kommune=0751');
  await settle();
  assert.strictEqual(requests.length, 2, 'a rule switch fetched again');
});

test('touches keeps the empty-set rules: DAGI with no member passes nothing, Area with none everything', async () => {
  const d = scopes();
  d.s.syncDagi('&kommune=0999');
  await settle();
  d.s.setRule('touches');
  assert.strictEqual(d.s.accepts(grpTxt(['a1'], 'a1')), false);
  const a = scopes();
  a.s.syncArea('EMPTY');
  await settle();
  a.s.setRule('touches');
  assert.strictEqual(a.s.accepts(grpTxt(['zz'])), true);
});

test('touches: Area AND DAGI, each must be touched', async () => {
  const { s } = scopes();
  s.syncArea('AARHUS'); // a1, a3
  s.syncDagi('&kommune=0751'); // a1, a2
  await settle();
  s.setRule('touches');
  assert.strictEqual(s.accepts(grpTxt(['a1'])), true, 'a1 is in both');
  assert.strictEqual(s.accepts(grpTxt(['a3'], 'a2')), true, 'a3 touches Area, the observer a2 DAGI');
  assert.strictEqual(s.accepts(grpTxt(['a3'])), false, 'Area only');
  assert.strictEqual(s.accepts(grpTxt(['a2'])), false, 'DAGI only');
});

test('acceptsGroup: From judges a group by its first observation; Touches by any', async () => {
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  const g = [grpTxt(['zz'], 'obsx'), grpTxt(['zz'], 'a2')];
  assert.strictEqual(s.acceptsGroup([advert('a1'), advert('zz')]), true);
  assert.strictEqual(s.acceptsGroup([advert('zz'), advert('a1')]), false, 'From: the first names the sender');
  assert.strictEqual(s.acceptsGroup(g), false);
  s.setRule('touches');
  assert.strictEqual(s.acceptsGroup(g), true, 'the second observation was heard by a member');
  assert.strictEqual(s.acceptsGroup([grpTxt(['zz'])]), false);
  assert.strictEqual(s.acceptsGroup([]), false, 'an empty group touches nothing');
});

test('acceptsGroup: Touches with Area AND DAGI touched by different observations', async () => {
  const { s } = scopes();
  s.syncArea('AARHUS');
  s.syncDagi('&kommune=0751');
  await settle();
  s.setRule('touches');
  assert.strictEqual(s.acceptsGroup([grpTxt(['a3']), grpTxt([], 'a2')]), true);
  assert.strictEqual(s.acceptsGroup([grpTxt(['a3']), grpTxt(['a3'])]), false);
});

test('no selection: every rule passes everything', () => {
  const { s } = scopes();
  s.setRule('touches');
  assert.strictEqual(s.accepts(grpTxt()), true);
  assert.strictEqual(s.acceptsGroup([grpTxt()]), true);
});

// ---------- Packets is unchanged ----------

test('Packets keeps the sender rule: packets.js never sets a rule; createScopes defaults to From', async () => {
  assert.ok(!/setRule|areaRule|acceptsGroup|AREA_RULE/.test(PACKETS), 'packets.js uses the area rule');
  const { s } = scopes();
  s.syncDagi('&kommune=0751');
  await settle();
  assert.strictEqual(s.accepts(grpTxt(['a1'], 'a2')), false);
  assert.strictEqual(s.accepts({ decoded_json: '{"type":"ADVERT","public_key":"a1"}' }), true, 'a row-shaped advert');
});

// ---------- the notice ----------

test('notice: no rule given (Packets) is the M2 text, word for word', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyNotice({ dagi: true }), FROM_TEXT);
});

test('notice: From names its rule after the M2 text', () => {
  const S = loadScopeFilter();
  assert.strictEqual(S.advertsOnlyNotice({ dagi: true, rule: 'from' }), FROM_TEXT + ' Rule: From the area.');
  assert.strictEqual(S.advertsOnlyNotice({ area: true, rule: 'from' }),
    'Area filter: only adverts are shown, because other packets do not name their sender. Rule: From the area.');
});

test('notice: Touches says what passes, for every packet type, and names its rule', () => {
  const S = loadScopeFilter();
  const t = S.advertsOnlyNotice({ area: true, dagi: true, rule: 'touches' });
  assert.strictEqual(t, 'Area and Danish-area filters: a packet is shown when its sender, a relay on its path ' +
    'or the observer that heard it is in the area. Rule: Touches the area.');
  assert.ok(!/only adverts/.test(t));
});

test('notice: loading and an empty Area say the same under both rules', () => {
  const S = loadScopeFilter();
  for (const rule of ['from', 'touches']) {
    assert.strictEqual(S.advertsOnlyNotice({ dagi: true, loading: true, rule }),
      'Danish-area filter: loading the member nodes; no packet is shown until they load.');
    assert.strictEqual(S.advertsOnlyNotice({ area: true, areaEmpty: true, rule }),
      'Area filter: no node with a position lies in the selected area, so it does not filter the feed.');
  }
  assert.strictEqual(S.advertsOnlyNotice({ rule: 'touches' }), '', 'no selection, no notice');
});

// ---------- Live ----------

function liveCtx(o) {
  const requests = [];
  const hashWrites = [];
  const S = loadScopeFilter();
  const els = {};
  const button = (rule) => ({
    dataset: { rule }, attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
  });
  els.liveAreaRule = { hidden: true, buttons: [button('from'), button('touches')],
    querySelectorAll() { return this.buttons; } };
  els.liveScopeNotice = { hidden: true };
  // The panel PR's one-line notice: the explanation (the full text) and the
  // line (the rule in a few words) are its parts.
  for (const id of ['liveScopeWhy', 'liveScopeRule', 'liveScopeCount', 'liveScopeLine']) els[id] = { textContent: '', title: '' };
  const ctx = {
    console, Promise, Set,
    ScopeMemberFilter: S,
    AreaFilter: { getAreaParam: () => o.area() },
    DagiFilter: { queryString: () => o.dagi(), hiddenCount: () => Promise.resolve(0), hiddenNotice: () => '' },
    getParsedDecoded: () => null,
    fetchAllNodes: (q) => {
      requests.push(q);
      const m = /kommune=0751/.test(q) ? ['a1', 'a2'] : [];
      return Promise.resolve({ nodes: m.map((pk) => ({ public_key: pk })) });
    },
    document: { getElementById: (id) => els[id] || null, querySelector: () => null },
    memberScopes: null, memberRetryTimer: null, memberRetryDelay: 0, memberSelectionKey: null,
    memberLoadingText: '', liveNoticeGeneration: 0, liveTimeouts: new Set(),
    areaRule: o.rule || 'from',
    kioskOn: !!o.kiosk,
    kiosk: null, // #1327 review F4: renderMemberLoading also tells a kiosk
    liveLater: () => ({}), clearTimeout() {},
    addEventListener() {}, removeEventListener() {},
    setLiveHashParam: (k, v) => hashWrites.push([k, v]),
    rebuilds: 0,
    rebuildFeedList() { ctx.rebuilds++; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext((LIVE.match(/\n  const MEMBER_RETRY_MIN_MS = \d+;\n  const MEMBER_RETRY_MAX_MS = \d+;/) || [''])[0].replace(/const /g, 'var '), ctx);
  vm.runInContext(
    'var FEED_EMPTY_TEXT = "", FEED_LOADING_TEXT = "";' +
    liveFn('syncLiveMemberScopes') + liveFn('scheduleMemberRetry') + liveFn('liveMemberScopesReady') +
    liveFn('resetMemberRetry') + liveFn('passesLiveMemberFilters') + liveFn('liveScopeSelection') +
    liveFn('renderLiveScopeNotice') + liveFn('renderMemberLoading') + liveFn('feedEmptyText') + liveFn('syncKioskLoading') +
    liveFn('setLiveScopeWhyOpen') + liveFn('renderAreaRule') + liveFn('setLiveAreaRule'), ctx);
  return { ctx, els, requests, hashWrites };
}

test('Live: passesLiveMemberFilters goes through acceptsGroup with the active rule', async () => {
  const t = liveCtx({ area: () => '', dagi: () => '&kommune=0751', rule: 'touches' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  assert.strictEqual(t.ctx.memberScopes.rule(), 'touches', 'a new set took the active rule');
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt(['a1'])]), true);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt(['zz']), grpTxt([], 'a2')]), true);
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt(['zz'])]), false);
  assert.ok(/acceptsGroup\(packets\)/.test(liveFn('passesLiveMemberFilters')));
});

test('Live: setLiveAreaRule switches the rule, writes the hash, re-renders the notice and rebuilds the feed, fetching nothing', async () => {
  const t = liveCtx({ area: () => '', dagi: () => '&kommune=0751' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  const before = t.requests.length;
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt(['a1'])]), false);
  t.ctx.setLiveAreaRule('touches');
  assert.strictEqual(t.ctx.areaRule, 'touches');
  assert.strictEqual(t.ctx.passesLiveMemberFilters([grpTxt(['a1'])]), true, 'the open feed switched without a reload');
  assert.deepStrictEqual(t.hashWrites, [['areaRule', 'touches']]);
  assert.strictEqual(t.ctx.rebuilds, 1);
  assert.ok(/Rule: Touches the area\.$/.test(t.els.liveScopeWhy.textContent), t.els.liveScopeWhy.textContent);
  assert.strictEqual(t.els.liveScopeRule.textContent, 'Touches the area: any type', 'the one line names the rule');
  t.ctx.setLiveAreaRule('touches');
  assert.strictEqual(t.ctx.rebuilds, 1, 'the same rule again does nothing');
  t.ctx.setLiveAreaRule('from');
  assert.deepStrictEqual(t.hashWrites[1], ['areaRule', ''], 'From (the default) leaves the hash');
  assert.ok(/Rule: From the area\.$/.test(t.els.liveScopeWhy.textContent));
  assert.strictEqual(t.els.liveScopeRule.textContent, 'From the area: adverts only');
  await settle();
  assert.strictEqual(t.requests.length, before, 'a rule switch sent a request');
});

test('Live kiosk: a switch to From writes areaRule=from (the kiosk default is Touches); Touches leaves it', async () => {
  const t = liveCtx({ area: () => '', dagi: () => '&kommune=0751', rule: 'touches', kiosk: true });
  t.ctx.setLiveAreaRule('from');
  assert.deepStrictEqual(t.hashWrites, [['areaRule', 'from']]);
  t.ctx.setLiveAreaRule('touches');
  assert.deepStrictEqual(t.hashWrites[1], ['areaRule', '']);
});

test('Live: the selector is hidden with no filter and shows the active rule with one', async () => {
  let dagi = '';
  const t = liveCtx({ area: () => '', dagi: () => dagi });
  t.ctx.renderLiveScopeNotice();
  assert.strictEqual(t.els.liveAreaRule.hidden, true);
  dagi = '&kommune=0751';
  t.ctx.syncLiveMemberScopes();
  await settle();
  t.ctx.renderLiveScopeNotice();
  assert.strictEqual(t.els.liveAreaRule.hidden, false);
  const checked = () => t.els.liveAreaRule.buttons.map(b => b.getAttribute('aria-checked'));
  assert.deepStrictEqual(checked(), ['true', 'false']);
  t.ctx.setLiveAreaRule('touches');
  assert.deepStrictEqual(checked(), ['false', 'true']);
});

test('Live: only the checked radio is a Tab stop (roving tabindex, #1087 review N3)', async () => {
  const t = liveCtx({ area: () => '', dagi: () => '&kommune=0751' });
  t.ctx.syncLiveMemberScopes();
  await settle();
  t.ctx.renderLiveScopeNotice();
  const tabs = () => t.els.liveAreaRule.buttons.map(b => b.getAttribute('tabindex'));
  assert.deepStrictEqual(tabs(), ['0', '-1']);
  t.ctx.setLiveAreaRule('touches');
  assert.deepStrictEqual(tabs(), ['-1', '0']);
});

test('Live: the arrow keys check and focus the next radio, wrapping; other keys do nothing (#1087 review N3)', async () => {
  const t = liveCtx({ area: () => '', dagi: () => '&kommune=0751' });
  const on = {};
  const el = t.els.liveAreaRule;
  el.addEventListener = (type, fn) => { on[type] = fn; };
  let focused = null;
  el.buttons.forEach(b => { b.focus = () => { focused = b; }; });
  vm.runInContext(liveConst('AREA_RULE_KEYS') + liveFn('wireAreaRule'), t.ctx);
  t.ctx.syncLiveMemberScopes();
  await settle();
  t.ctx.wireAreaRule();
  assert.strictEqual(typeof on.keydown, 'function', 'no keydown listener on the selector');
  const [from, touches] = el.buttons;
  const key = (k, target) => { const e = { key: k, target, prevented: false, preventDefault() { this.prevented = true; } }; on.keydown(e); return e; };
  assert.ok(key('ArrowRight', from).prevented);
  assert.strictEqual(t.ctx.areaRule, 'touches');
  assert.strictEqual(focused, touches);
  assert.deepStrictEqual(t.hashWrites.at(-1), ['areaRule', 'touches']);
  key('ArrowRight', touches);
  assert.strictEqual(t.ctx.areaRule, 'from', 'ArrowRight wraps from the last radio to the first');
  assert.strictEqual(focused, from);
  key('ArrowLeft', from);
  assert.strictEqual(t.ctx.areaRule, 'touches', 'ArrowLeft wraps from the first radio to the last');
  key('ArrowUp', touches);
  assert.strictEqual(t.ctx.areaRule, 'from');
  key('ArrowDown', from);
  assert.strictEqual(t.ctx.areaRule, 'touches');
  const rebuilds = t.ctx.rebuilds;
  assert.strictEqual(key('Tab', touches).prevented, false, 'Tab leaves the group');
  assert.strictEqual(key('a', touches).prevented, false);
  assert.strictEqual(key('ArrowLeft', el).prevented, false, 'a key on the group itself, not a radio');
  assert.strictEqual(t.ctx.rebuilds, rebuilds);
});

test('Live init: the rule is read from the hash after kioskOn, before the first member sync', () => {
  const init = liveFn('init');
  const kiosk = init.indexOf('kioskOn = !!');
  const rule = init.indexOf('areaRule = ScopeMemberFilter.parseAreaRule(');
  const nodes = init.indexOf('\n    loadNodes();\n    initResizeHandler();'); // #1903: started, awaited later
  assert.ok(kiosk > 0 && rule > kiosk && rule < nodes, 'order: kiosk ' + kiosk + ', rule ' + rule + ', loadNodes ' + nodes);
  assert.ok(/getHashParams\(\)\.get\(ScopeMemberFilter\.AREA_RULE_PARAM\)/.test(init));
});

test('Live markup: #liveAreaRule is a radiogroup of two radios between the DAGI control and the notice', () => {
  const a = LIVE.indexOf('id="liveDagiFilter"');
  const r = LIVE.indexOf('id="liveAreaRule"');
  const n = LIVE.indexOf('id="liveScopeNotice"');
  assert.ok(a > 0 && r > a && n > r, 'order');
  const block = LIVE.slice(r, n);
  assert.ok(/role="radiogroup"/.test(block));
  // The full name is the accessible name; the visible label shortens to its
  // first word on a phone (#1087 review N2), the rest in .live-area-rule-more.
  assert.ok(/role="radio" data-rule="from" aria-checked="true" tabindex="0" aria-label="From the area"[^>]*>From<span class="live-area-rule-more"> the area<\/span></.test(block), block);
  assert.ok(/role="radio" data-rule="touches" aria-checked="false" tabindex="-1" aria-label="Touches the area"[^>]*>Touches<span class="live-area-rule-more"> the area<\/span></.test(block), block);
});

test('Live CSS: the selector is display: none while hidden, and its short labels and shared row are for phones only (#1087 review N1, N2)', () => {
  const CSS = fs.readFileSync(__dirname + '/public/live.css', 'utf8');
  assert.ok(/\.live-controls-body \.live-area-rule\[hidden\] \{ display: none; \}/.test(CSS), 'the class rule beats the [hidden] attribute');
  const phone = CSS.slice(CSS.indexOf('.live-dagi-rule { display: contents; }'));
  assert.ok(/^\.live-dagi-rule \{ display: contents; \}\s*@media \(max-width: 640px\) \{/.test(phone), 'the row is not phone-only');
  const block = phone.slice(0, phone.indexOf('\n}\n') + 3);
  assert.ok(/\.live-dagi-rule:has\(> \.live-area-rule:not\(\[hidden\]\)\) \{[^}]*display: flex;/.test(block), block);
  assert.ok(/\.live-area-rule-more \{ display: none; \}/.test(block), block);
});

test('Live: the selector listener is on its own element (gone with the page), none on window or document', () => {
  const w = liveFn('wireAreaRule');
  assert.ok(/getElementById\('liveAreaRule'\)/.test(w));
  assert.ok(!/window\.addEventListener|document\.addEventListener/.test(w), w);
});

// ---------- perf ----------

test('perf: Touches over 30,000 Live-shaped messages with 64-hop paths stays under 300 ms', async () => {
  const { s } = scopes();
  s.syncArea('AARHUS');
  s.syncDagi('&kommune=0751');
  await settle();
  s.setRule('touches');
  const longPath = (n, tail) => { const a = []; for (let i = 0; i < n; i++) a.push('h' + i.toString(16).padStart(62, '0')); if (tail) a.push(tail); return a; };
  const msgs = [];
  for (let i = 0; i < 30000; i++) {
    const r = i % 4;
    // Worst case: a non-member walks every hop of a 64-hop path, twice.
    msgs.push([r === 0 ? grpTxt(longPath(63, 'a1')) : r === 1 ? grpTxt(longPath(64), 'a1') : grpTxt(longPath(64), 'zz')]);
  }
  const runs = [];
  let kept = 0;
  for (let r = 0; r < 7; r++) {
    kept = 0;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < msgs.length; i++) if (s.acceptsGroup(msgs[i])) kept++;
    runs.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  runs.sort((a, b) => a - b);
  assert.strictEqual(kept, 15000, 'kept ' + kept);
  console.log('    perf: 30,000 messages x 64 hops, median ' + runs[3].toFixed(2) + ' ms, max ' + runs[6].toFixed(2) + ' ms');
  assert.ok(runs[3] < 300, 'median ' + runs[3].toFixed(2) + ' ms');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
})();
