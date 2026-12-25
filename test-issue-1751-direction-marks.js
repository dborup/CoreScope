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

const MARK_RE = /[‪-‮⁦-⁩]/;
const RLO = '‮', PDF = '‬', PDI = '⁩', LRI = '⁦';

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
  for (const m of ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩']) {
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

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
