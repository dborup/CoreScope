/**
 * #1751: names with invisible direction marks (U+202A–U+202E embeddings and
 * overrides, U+2066–U+2069 isolates) on the pages that kept their own copy of
 * escapeHtml or write names with textContent. #1740 made the global
 * escapeHtml in public/app.js drop them for display; these pages now use it,
 * and stripDirectionMarks (app.js) for text that is not HTML. A value that is
 * read back and compared (channel hash, data-node, filter text) keeps the
 * exact name.
 *
 * Loads the real public/app.js and the real page files in vm sandboxes: the
 * page sandbox gets app.js's own escapeHtml and stripDirectionMarks, as the
 * browser's window does.
 * Usage: node test-issue-1751-direction-marks.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const MARK_RE = /[\u202a-\u202e\u2066-\u2069]/;
const RLO = '\u202e', PDF = '\u202c', PDI = '\u2069', LRI = '\u2066';

function loadApp() {
  const noop = () => {};
  const el = () => ({ style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, appendChild: noop, setAttribute: noop, querySelector: () => null, querySelectorAll: () => [] });
  const store = {};
  const ctx = {
    window: { addEventListener: noop, dispatchEvent: noop, location: { hash: '', pathname: '/', search: '' },
      matchMedia: () => ({ matches: false, addEventListener: noop }) },
    document: { readyState: 'loading', documentElement: el(), body: el(), head: el(), createElement: el,
      getElementById: () => null, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    navigator: { userAgent: 'node' }, location: { hash: '', pathname: '/', search: '' },
    fetch: () => new Promise(noop), console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, performance,
  };
  ctx.self = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/app.js', 'utf8'), ctx, { filename: 'public/app.js' });
  return ctx;
}
const app = loadApp();

// The shared helpers as a page sees them on window (null: app.js not loaded).
function shared(withApp) {
  return withApp ? { escapeHtml: app.escapeHtml, stripDirectionMarks: app.stripDirectionMarks } : {};
}

console.log('\n=== #1751: stripDirectionMarks (app.js) ===');

test('app.js defines a global stripDirectionMarks', () => {
  assert.strictEqual(typeof app.stripDirectionMarks, 'function');
});

test('it removes each embedding, override and isolate mark and nothing else', () => {
  const s = app.stripDirectionMarks;
  for (const m of ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069']) {
    assert.strictEqual(s('Node' + m + 'Name'), 'NodeName');
  }
  for (const keep of ['Mesh 👨‍👩‍👧 ❤️', 'שלום רדיו', 'Node ‏עברית‎ 2', 'x؜y', '<b>&"\'']) {
    assert.strictEqual(s(keep), keep, 'kept as is (no HTML escaping either)');
  }
});

test('null, numbers and empty names', () => {
  const s = app.stripDirectionMarks;
  assert.strictEqual(s(null), '');
  assert.strictEqual(s(undefined), '');
  assert.strictEqual(s(0), '0');
  assert.strictEqual(s(RLO + PDI), '');
});

// ---------------------------------------------------------------------------
console.log('\n=== #1751: Channels ===');

function loadChannels(withApp) {
  const noop = () => {};
  const els = { chMessages: { innerHTML: '' } };
  const fakeEl = () => ({ addEventListener: noop, querySelector: () => null, querySelectorAll: () => [], classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild: noop, removeChild: noop, setAttribute: noop, getAttribute: () => null, textContent: '', innerHTML: '', style: {}, dataset: {} });
  const doc = {
    readyState: 'complete', createElement: fakeEl, head: fakeEl(), body: fakeEl(),
    documentElement: { getAttribute: () => 'light' },
    getElementById: (id) => els[id] || null, querySelectorAll: () => [], querySelector: () => null, addEventListener: noop,
  };
  const win = Object.assign({ addEventListener: noop, matchMedia: () => ({ matches: false }) }, shared(withApp));
  const ctx = {
    window: win, document: doc, console, Date, Math, JSON, Set, Map, Array, Object, Promise, Error, String,
    setTimeout, clearTimeout, setInterval, clearInterval, btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    history: { replaceState: noop, pushState: noop },
    location: { hash: '', href: '', pathname: '/' },
    navigator: { userAgent: 'node' },
    CSS: { escape: (s) => String(s) },
    RegionFilter: { getRegionParam: () => '' },
    api: () => Promise.resolve({}),
    CLIENT_TTL: {},
    formatHashHex: (h) => String(h),
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    registerPage: noop,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/channels.js', 'utf8'), ctx, { filename: 'public/channels.js' });
  return { w: win, els };
}

function textOf(html, cls) {
  const m = new RegExp('class="' + cls + '"[^>]*>([^<]*)<').exec(html);
  return m ? m[1] : null;
}
function attrsOf(html, attr) {
  const out = [];
  const re = new RegExp(attr + '="([^"]*)"', 'g');
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

const CH_NAME = '#mes' + RLO + 'h' + PDI;   // a hashtag channel: its hash is its name
const SENDER = 'Ali' + PDI + RLO + 'ce';

test('desktop channel row: name, badge and labels hold no mark; the hash attributes keep the exact name', () => {
  const { w } = loadChannels(true);
  const html = w._channelsRenderChannelRowForTest({ hash: CH_NAME, name: CH_NAME, messageCount: 3, lastActivityMs: Date.now(),
    lastSender: SENDER, lastMessage: 'hej', unread: 2 });
  assert.strictEqual(textOf(html, 'ch-item-name'), '#mesh');
  assert.ok(!MARK_RE.test(textOf(html, 'ch-item-preview')), 'preview: ' + textOf(html, 'ch-item-preview'));
  assert.ok(textOf(html, 'ch-item-preview').startsWith('Alice: '), 'preview reads unturned');
  for (const a of attrsOf(html, 'aria-label')) assert.ok(!MARK_RE.test(a), 'aria-label ' + JSON.stringify(a));
  for (const attr of ['data-hash', 'data-channel', 'data-channel-hash', 'data-unread-channel']) {
    const v = attrsOf(html, attr);
    assert.ok(v.length > 0, attr + ' present');
    for (const x of v) assert.strictEqual(x, CH_NAME, attr + ' keeps the exact name');
  }
});

test('desktop channel row of a saved key: the row menu keeps the exact hash, its label holds no mark', () => {
  const { w } = loadChannels(true);
  const html = w._channelsRenderChannelRowForTest({ hash: CH_NAME, name: CH_NAME, userAdded: true, encrypted: true });
  assert.deepStrictEqual(attrsOf(html, 'data-row-menu'), [CH_NAME]);
  assert.ok(attrsOf(html, 'aria-label').some(a => a === 'Actions for #mesh'), JSON.stringify(attrsOf(html, 'aria-label')));
});

test('mobile channel row: name and preview hold no mark; data-hash keeps the exact name', () => {
  const { w } = loadChannels(true);
  const html = w._channelsRenderChannelRowMobileForTest({ hash: CH_NAME, name: CH_NAME, lastActivityMs: Date.now(),
    lastSender: SENDER, lastMessage: 'hej' });
  assert.strictEqual(textOf(html, 'ch-row-name'), '#mesh');
  assert.strictEqual(textOf(html, 'ch-row-preview'), 'Alice: hej');
  assert.ok(!MARK_RE.test(html.replace(/data-hash="[^"]*"/, '')), 'no mark outside data-hash: ' + html);
  assert.deepStrictEqual(attrsOf(html, 'data-hash'), [CH_NAME]);
});

test('messages: the sender and a mention hold no mark; data-node decodes to the exact name', () => {
  const { w, els } = loadChannels(true);
  w._channelsSetStateForTest({ messages: [{ sender: SENDER, text: 'hi @[Bo' + RLO + 'b] ok', timestamp: '2026-12-25T10:00:00Z' }] });
  w._channelsRenderMessagesForTest();
  const html = els.chMessages.innerHTML;
  assert.ok(html.length > 0, 'rendered');
  assert.ok(!MARK_RE.test(html), 'no mark in the message HTML');
  assert.ok(html.includes('>Alice</div>'), 'sender reads unturned');
  // Without its marks a right-to-left text would read in the page's direction.
  assert.ok(/class="ch-msg-bubble[^>]*dir="auto"/.test(html), 'the bubble follows the direction of its text: ' + html);
  assert.ok(html.includes('>@Bob</span> ok'), 'mention reads unturned: ' + html);
  const nodes = attrsOf(html, 'data-node').map(b => decodeURIComponent(Buffer.from(b, 'base64').toString('binary')));
  assert.ok(nodes.includes(SENDER), 'sender lookup keeps the exact name: ' + JSON.stringify(nodes));
  assert.ok(nodes.includes('Bo' + RLO + 'b'), 'mention lookup keeps the exact name: ' + JSON.stringify(nodes));
});

test('channel header: the name holds no mark', () => {
  const { w } = loadChannels(true);
  const textEl = { textContent: '', title: '' };
  w._channelsSetChannelHeaderForTest({ querySelector: () => textEl }, CH_NAME, 5, null, '');
  assert.strictEqual(textEl.textContent, '#mesh — 5 messages');
});

test('catalogue row: the visible name holds no mark; the add button keeps the exact name', () => {
  const { w } = loadChannels(true);
  const html = w._channelsRenderKnownChannelRowForTest({ channel: CH_NAME, description: 'Danish "mesh"', region: 'dk' });
  assert.strictEqual(textOf(html, 'ch-channel-name'), '#mesh');
  assert.deepStrictEqual(attrsOf(html, 'data-channel'), [CH_NAME]);
  assert.deepStrictEqual(attrsOf(html, 'data-known-channel'), [CH_NAME]);
  assert.ok(html.includes('DK · Danish &quot;mesh&quot;'), html);
});

test('without app.js (channels.js alone) rows still escape HTML as before', () => {
  const { w } = loadChannels(false);
  const html = w._channelsRenderChannelRowForTest({ hash: '#"><img>', name: '#"><img>', messageCount: 1 });
  assert.ok(!/<img/.test(html) && html.includes('data-hash="#&quot;&gt;&lt;img&gt;"'), html);
  const textEl = { textContent: '', title: '' };
  w._channelsSetChannelHeaderForTest({ querySelector: () => textEl }, '#x', 1, null, '');
  assert.strictEqual(textEl.textContent, '#x — 1 messages');
});

// ---------------------------------------------------------------------------
console.log('\n=== #1751: Packets path hops (hop-display.js) ===');

function loadHopDisplay(withApp) {
  const noop = () => {};
  const popovers = [];
  const win = Object.assign({ scrollX: 0, scrollY: 0, innerWidth: 1280 }, shared(withApp));
  const ctx = {
    window: win, console,
    document: { addEventListener: noop, querySelector: () => null,
      createElement: () => { const el = { style: {}, innerHTML: '' }; popovers.push(el); return el; },
      body: { appendChild: noop } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/hop-display.js', 'utf8'), ctx, { filename: 'public/hop-display.js' });
  return { HD: win.HopDisplay, popovers };
}

const HOP_NAME = 'Rep' + RLO + 'eater' + PDI;

test('a resolved hop: the name and its title hold no mark', () => {
  const { HD } = loadHopDisplay(true);
  const html = HD.renderHop('ab', { name: HOP_NAME, pubkey: 'ab'.repeat(32) });
  assert.ok(!MARK_RE.test(html), html);
  assert.ok(html.includes('>Repeater</a>'), html);
  const trunc = HD.renderHop('ab', { name: HOP_NAME }, { truncate: 4, link: false });
  assert.ok(!MARK_RE.test(trunc), trunc);
});

test('an inferred hop (packet detail) holds no mark', () => {
  const { HD } = loadHopDisplay(true);
  const html = HD.renderHop('ab', { name: HOP_NAME, pubkey: 'ab'.repeat(32), confidence: 0.95, candidates: [] });
  assert.ok(!MARK_RE.test(html) && html.includes('>Repeater</a>'), html);
});

test('the candidates button keeps the exact names in data-conflict, the popover shows none', () => {
  const { HD, popovers } = loadHopDisplay(true);
  const conflicts = [{ name: HOP_NAME, pubkey: 'ab'.repeat(32), regional: true }, { name: 'Other' + LRI, pubkey: 'ac'.repeat(32), regional: true }];
  const html = HD.renderHop('ab', { name: HOP_NAME, conflicts });
  const m = /data-conflict='([^']*)'/.exec(html);
  assert.ok(m, 'data-conflict present');
  const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  assert.strictEqual(data.conflicts[0].name, HOP_NAME, 'read back exactly');
  assert.ok(!MARK_RE.test(html.replace(/data-conflict='[^']*'/, '')), 'no mark outside data-conflict: ' + html);
  HD._showConflictPopover({ getBoundingClientRect: () => ({ bottom: 0, left: 0 }) }, data.h, data.conflicts, false, null);
  const pop = popovers[popovers.length - 1].innerHTML;
  assert.ok(pop.includes('>Repeater</span>') && !MARK_RE.test(pop), pop);
});

test('without app.js (hop-display.js alone) hops still escape HTML as before', () => {
  const { HD } = loadHopDisplay(false);
  const html = HD.renderHop('ab', { name: '<b>x</b>' }, { link: false });
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'), html);
});

test('30,000 path rows of 4 hops take at most twice as long with the shared escapeHtml as with the old local copy', () => {
  const shared = loadHopDisplay(true).HD, local = loadHopDisplay(false).HD;
  const rows = [];
  for (let i = 0; i < 30000; i++) {
    const hops = [];
    for (let k = 0; k < 4; k++) {
      const h = ((i * 7 + k * 13) % 256).toString(16).padStart(2, '0');
      hops.push([h, { name: 'Repeater ' + h + (i % 50 === 0 ? ' \u202eevil' : ' Ålborg 📡'), pubkey: h.repeat(32) }]);
    }
    rows.push(hops);
  }
  const run = (HD) => { let n = 0; for (const r of rows) n += r.map(([h, e]) => HD.renderHop(h, e, { badge: false })).join('→').length; return n; };
  run(shared); run(local); // warm up
  let bestShared = Infinity, bestLocal = Infinity;
  for (let r = 0; r < 5; r++) { // interleaved, so a busy machine slows both alike
    let t0 = process.hrtime.bigint(); run(local); bestLocal = Math.min(bestLocal, Number(process.hrtime.bigint() - t0) / 1e6);
    t0 = process.hrtime.bigint(); run(shared); bestShared = Math.min(bestShared, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  console.log('     30,000 rows: shared ' + bestShared.toFixed(1) + ' ms, old local copy ' + bestLocal.toFixed(1) + ' ms (best of 5)');
  assert.ok(bestShared <= bestLocal * 2, 'shared ' + bestShared.toFixed(1) + ' ms vs local ' + bestLocal.toFixed(1) + ' ms');
});

test('Packets channel filter: option text drops the marks, the value keeps the hash', () => {
  const src = fs.readFileSync('public/packets.js', 'utf8');
  const m = /const optText = (\(s\) => [^;]*);/.exec(src);
  assert.ok(m, 'optText helper');
  const optText = vm.runInNewContext(m[1], { stripDirectionMarks: app.stripDirectionMarks });
  assert.strictEqual(optText(CH_NAME), '#mesh');
  assert.strictEqual(vm.runInNewContext(m[1], {})(CH_NAME), CH_NAME, 'alone: as given');
  assert.ok(src.includes('opt.value = v;\n          opt.textContent = optText(ch.name || v);'), 'channel options');
  assert.strictEqual((src.match(/opt\.textContent = optText\(filters\.channel\);/g) || []).length, 2, 'both pre-seeded options');
});

// ---------------------------------------------------------------------------
console.log('\n=== #1751: Home (home.js, my-mesh-overview.js) ===');

function fakeEl(tag) {
  return { tagName: tag, className: '', textContent: '', title: '', children: [], style: {}, dataset: {},
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this[k] = v; },
    replaceChildren(f) { this.children = f ? f.children : []; }, addEventListener() {} };
}
function loadHome(withApp) {
  const noop = () => {};
  const doc = { createElement: fakeEl, createDocumentFragment: () => fakeEl('#fragment'), getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, documentElement: fakeEl('html') };
  const win = Object.assign({ addEventListener: noop, removeEventListener: noop }, shared(withApp));
  const ctx = { window: win, document: doc, console, registerPage: noop, HeardBy: { observerName: (o) => o.name },
    setTimeout, clearTimeout, localStorage: { getItem: () => null, setItem: noop } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/home.js', 'utf8'), ctx, { filename: 'public/home.js' });
  return { w: win, doc };
}

test('home.js escapeHtml: names drop their marks, all five characters are escaped', () => {
  const { w } = loadHome(true);
  assert.strictEqual(w._homeEscapeHtmlForTest('No' + RLO + 'de <b>"\''), 'Node &lt;b&gt;&quot;&#39;');
});

test('home.js alone: escapeHtml escapes & < > as before', () => {
  const { w } = loadHome(false);
  assert.strictEqual(w._homeEscapeHtmlForTest('a<b>&'), 'a&lt;b&gt;&amp;');
});

test('area card text (busiest repeaters) holds no mark', () => {
  const { w } = loadHome(true);
  const a = w._homeAreaElForTest('a', 'home-area-repeater', HOP_NAME);
  assert.strictEqual(a.textContent, 'Repeater');
  assert.strictEqual(w._homeAreaElForTest('p', '', null).textContent, '', 'no text stays unset');
});

test('observers dialog: the observer names hold no mark', () => {
  const { w, doc } = loadHome(true);
  const title = fakeEl('h2'), list = fakeEl('ul'), close = fakeEl('button');
  const dialog = Object.assign(fakeEl('dialog'), { querySelector: (sel) => sel === '#homeObserversTitle' ? title : sel === '.mnc-dialog-list' ? list : close,
    showModal() {}, close() {} });
  const trigger = { closest: () => ({ querySelector: () => ({ textContent: 'My node' }) }) };
  doc.getElementById = (id) => (id === 'homeObserversDialog' ? dialog : null);
  w._homeShowObserversForTest(trigger, { direct: [{ name: 'Obs' + PDI + RLO + ' A' }], relay: [{ name: LRI + 'Obs B' }] });
  assert.ok(!MARK_RE.test(title.textContent), title.textContent);
  const names = list.children.map(c => c.textContent);
  assert.deepStrictEqual(names, ['Obs A', 'Obs B (via relay)']);
});

function loadOverview(withApp) {
  const ctx = Object.assign({ console }, shared(withApp));
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/my-mesh-overview.js', 'utf8'), ctx, { filename: 'public/my-mesh-overview.js' });
  return ctx.MyMeshOverview;
}

test('My Mesh cards and list rows (shared el): text holds no mark', () => {
  const MMO = loadOverview(true);
  const doc = { createElement: fakeEl };
  assert.strictEqual(MMO.parts.el(doc, 'div', 'mnc-name', HOP_NAME).textContent, 'Repeater');
  assert.strictEqual(MMO.parts.el(doc, 'span', 'x', 7).textContent, '7');
});

test('my-mesh-overview.js alone: text as given', () => {
  const MMO = loadOverview(false);
  assert.strictEqual(MMO.parts.el({ createElement: fakeEl }, 'div', 'mnc-name', HOP_NAME).textContent, HOP_NAME);
});

// ---------------------------------------------------------------------------
console.log('\n=== #1751: the other local escape copies (Analytics, Tools, node page, ...) ===');

// The source of `function NAME(` in FILE, braces matched, as the file has it.
function liftFn(file, name) {
  const src = fs.readFileSync(file, 'utf8');
  const at = src.search(new RegExp('function ' + name + '\\('));
  if (at < 0) throw new Error('no function ' + name + ' in ' + file);
  let i = src.indexOf('{', at), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(at, i + 1);
}
function runLifted(file, name, globals) {
  const ctx = Object.assign({}, globals);
  vm.createContext(ctx);
  vm.runInContext(liftFn(file, name) + '\nthis.__f = ' + name + ';', ctx, { filename: file });
  return ctx.__f;
}

const COPIES = [
  ['public/advert-interval-analytics.js', 'esc'], ['public/analytics.js', 'esc'], ['public/area-nodes-map.js', 'escapeHtml'],
  ['public/channel-proposals.js', 'esc'], ['public/filter-ux.js', '_esc'], ['public/gps-sanity.js', 'escapeHtml'],
  ['public/heard-by.js', 'esc'], ['public/mqtt-status-panel.js', 'escapeHTML'], ['public/network-digest.js', 'escapeHtml'],
  ['public/new-nodes.js', 'escapeHtml'], ['public/node-adverts.js', 'esc'], ['public/node-changes.js', 'escapeHtml'],
  ['public/observer-neighbors-tool.js', 'escapeHtml'], ['public/owner-badge.js', 'esc'], ['public/path-inspector.js', 'escapeHtml'],
  ['public/position-gaps.js', 'escapeHtml'], ['public/recommended-adverts.js', 'esc'], ['public/route-render.js', 'escapeHtml'],
  ['public/route-view-utils.js', 'escapeHtml'], ['public/terrain-profile.js', 'esc'],
];

test('each local copy uses the shared escapeHtml: marks dropped, exact on request', () => {
  for (const [file, name] of COPIES) {
    const f = runLifted(file, name, { window: shared(true) });
    assert.strictEqual(f('Ali' + RLO + 'ce <b>'), 'Alice &lt;b&gt;', file);
    assert.strictEqual(f('Ali' + RLO + 'ce', true), 'Ali' + RLO + 'ce', file + ' exact');
  }
});

test('each local copy still escapes alone (no app.js), as in the unit tests of its file', () => {
  for (const [file, name] of COPIES) {
    const f = runLifted(file, name, {});
    assert.strictEqual(f('a<b>&"'), 'a&lt;b&gt;&amp;&quot;', file);
  }
});

test('values that are read back keep the exact name', () => {
  const pins = [
    ['public/observer-neighbors-tool.js', `data-scope-name="' + escapeHtml(name, true) + '"`],   // POSTed as the scope name
    ['public/analytics.js', `data-wd-sender="' + esc(sender, true) + '"`],                         // sent as sender=
    ['public/analytics.js', `value="' + esc(noScopeFilter.q, true) + '"`],                         // the search box, read as typed
    ['public/network-digest.js', `data-area-label="' + escapeHtml(a.label, true) + '"`],            // key of expandedAreas
    ['public/position-gaps.js', `data-area-key="' + escapeHtml(g.areaKey, true) + '"`],            // compared with r.areaKey
    ['public/filter-ux.js', `data-name="' + _esc(f.name, true) + '"`],                             // deletes the saved filter by name
  ];
  for (const [file, snippet] of pins) assert.ok(fs.readFileSync(file, 'utf8').includes(snippet), file + ': ' + snippet);
});

test('document.title (page-title.js): the node name holds no mark', () => {
  const doc = { title: '' };
  const ctx = { window: Object.assign(shared(true), { document: doc }), console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/page-title.js', 'utf8'), ctx, { filename: 'public/page-title.js' });
  const pt = ctx.window.PageTitle;
  pt.setRoute('nodes');
  assert.ok(pt.setEntity(HOP_NAME, pt.visit()), 'entity set');
  assert.strictEqual(doc.title, 'Nodes · Repeater · CoreScope');
});

test('node page header and side pane title go through plainName', () => {
  const src = fs.readFileSync('public/nodes.js', 'utf8');
  assert.ok(src.includes("title.textContent = plainName(n.name || pubkey.slice(0, 12));"), 'full page header');
  assert.ok(src.includes("titleEl.textContent = plainName(n.name || n.advert_name ||"), 'side pane title');
  const plainName = runLifted('public/nodes.js', 'plainName', { stripDirectionMarks: app.stripDirectionMarks });
  assert.strictEqual(plainName(HOP_NAME), 'Repeater');
  assert.strictEqual(runLifted('public/nodes.js', 'plainName', {})(HOP_NAME), HOP_NAME, 'alone: as given');
});

test('map labels (My Mesh map, own route, approximate observer) hold no mark', () => {
  const doc = { createElement: fakeEl };
  const mm = runLifted('public/my-mesh-map.js', 'el', { root: shared(true) });
  assert.strictEqual(mm(doc, 'strong', null, HOP_NAME).textContent, 'Repeater');
  const route = runLifted('public/own-route-map.js', 'plain', { root: shared(true) });
  assert.strictEqual(route(HOP_NAME), 'Repeater');
  const approx = runLifted('public/observer-approx-overlay.js', 'textEl', { window: shared(true) });
  assert.strictEqual(approx(doc, 'obs-approx-nb-name', HOP_NAME).textContent, 'Repeater');
  assert.strictEqual(runLifted('public/observer-approx-overlay.js', 'textEl', {})(doc, 'x', HOP_NAME).textContent, HOP_NAME, 'alone: as given');
});

test('own route labels go through plain()', () => {
  const src = fs.readFileSync('public/own-route-map.js', 'utf8');
  assert.ok(src.includes('e.textContent = plain(t);') && src.includes('m.label.textContent = plain(c.name || c.prefix)'), 'both label sinks');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
