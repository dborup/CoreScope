/**
 * #1986: Channels shows a picture message (im3:/im4: text, or a GRP_DATA
 * picture the server lists with that text) with a Show picture button and
 * no picture before a press; channelPictures off keeps the text as before.
 * Runs the real public/channels.js, channel-data.js and channel-picture.js
 * in a vm context. The browser behaviour (press, draw, hide, live update)
 * is in test-1986-channel-pictures-e2e.js.
 *
 * Run: node test-channels-picture-1986.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const IM4_TEXT = 'im4:OaI@wX{q5#LG)bE8p|ngxF;j[RUOH0CA';
// A picture text by detect()'s rule, shaped like markup (review of PR 1995, finding 3).
const MARKUP_TEXT = 'im4:<img/src=x/onerror=alert(document.domain)>';

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function makeSandbox(enabled) {
  const noop = () => {};
  const fakeEl = () => ({
    addEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild: noop, removeChild: noop, setAttribute: noop, getAttribute: () => null,
    textContent: '', innerHTML: '', style: {}, dataset: {}, scrollTop: 0, scrollHeight: 0,
  });
  const chMessagesEl = fakeEl();
  const doc = {
    readyState: 'complete', createElement: fakeEl, head: fakeEl(), body: fakeEl(),
    documentElement: fakeEl(),
    getElementById: (id) => (id === 'chMessages' ? chMessagesEl : null),
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: noop,
  };
  const win = { addEventListener: noop, matchMedia: () => ({ matches: false, addListener: noop, addEventListener: noop }), MC_CHANNEL_PICTURES: enabled };
  const ctx = {
    window: win, document: doc, console, Date, Math, JSON, Set, Map, Array, Object, Promise, Response: function () {}, Error, RegExp, Number, String,
    setTimeout, clearTimeout, setInterval, clearInterval,
    history: { replaceState: noop, pushState: noop },
    location: { hash: '', href: '', pathname: '/' },
    navigator: { userAgent: 'node' },
    RegionFilter: { getRegionParam: () => '' },
    api: () => Promise.resolve({ messages: [] }),
    CLIENT_TTL: {},
    registerPage: noop,
    truncate: (s, n) => (s.length > n ? s.slice(0, n) + '…' : s),
    formatHashHex: (h) => String(h),
    formatSecondsAgo: () => '1m',
    channelDisplayName: (c) => c && c.name,
    escapeHtml,
    getSenderColor: () => '#123456',
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
  };
  vm.createContext(ctx);
  for (const f of ['public/channel-data.js', 'public/channel-picture.js']) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  try {
    vm.runInContext(fs.readFileSync('public/channels.js', 'utf8'), ctx, { filename: 'channels.js' });
  } catch (e) { /* only the exported render helpers are needed */ }
  return { ctx, win, chMessagesEl };
}

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const msgs = () => [
  { sender: 'Ann', text: 'hello', timestamp: '2026-12-01T12:00:00Z', packetHash: 'h1' },
  { sender: 'Bo <b>', text: IM4_TEXT, timestamp: '2026-12-01T12:01:00Z', packetHash: 'h2' },
  { sender: 'Cy', text: 'im:ABCDEFGHijklmno', timestamp: '2026-12-01T12:02:00Z', packetHash: 'h3' },
  { sender: 'Mallory', text: MARKUP_TEXT, timestamp: '2026-12-01T12:03:00Z', packetHash: 'h4' },
];

function render(enabled) {
  const { win, chMessagesEl } = makeSandbox(enabled);
  win._channelsSetStateForTest({ messages: msgs(), selectedHash: 'Public' });
  win._channelsRenderMessagesForTest();
  return chMessagesEl.innerHTML;
}

console.log('\n=== #1986 Channels: picture messages ===');

test('a picture message: one Show picture button with its size, no picture before a press', () => {
  const html = render(true);
  assert.strictEqual((html.match(/data-ch-pic-show/g) || []).length, 2, 'h2 and the markup-shaped h4; not h3 (im:)');
  assert.ok(html.includes('data-ch-pic="h2"'));
  assert.ok(html.includes('27 bytes (IM4)'));
  assert.ok(html.includes('ch-msg-picture'));
  assert.ok(!/<canvas|<img/.test(html), 'nothing drawn');
  // The text is kept only as the hidden original.
  const bubble = html.slice(html.indexOf('data-ch-pic="h2"'));
  assert.ok(bubble.includes('<code class="ch-pic-orig" hidden>'));
});

test('the sender stays escaped and a plain message is unchanged', () => {
  const html = render(true);
  assert.ok(html.includes('Bo &lt;b&gt;') && !html.includes('Bo <b>'));
  assert.ok(html.includes('>hello</div>'));
});

test('im: (no decoder): Unsupported picture format, the original text one press away', () => {
  const html = render(true);
  const block = html.slice(html.indexOf('data-ch-pic="h3"'));
  assert.ok(block.includes('Unsupported picture format'));
  assert.ok(block.includes('data-ch-pic-orig'));
  assert.ok(block.includes('<code class="ch-pic-orig" hidden>im:ABCDEFGHijklmno</code>'));
});

test('a picture text shaped like markup is a picture block whose original text is escaped', () => {
  const html = render(true);
  const block = html.slice(html.indexOf('data-ch-pic="h4"'));
  assert.ok(html.includes('data-ch-pic="h4"'), 'a picture block');
  assert.ok(!/<img/i.test(html), 'no element from the text');
  assert.ok(block.includes('<code class="ch-pic-orig" hidden>' + escapeHtml(MARKUP_TEXT) + '</code>'), block.slice(0, 600));
});

test('channelPictures off: the page shows the text as before', () => {
  const html = render(false);
  assert.ok(!html.includes('data-ch-pic'));
  assert.ok(!html.includes('ch-msg-picture'));
  assert.ok(html.includes(escapeHtml(IM4_TEXT)) || html.includes(IM4_TEXT));
  assert.ok(!/<img/i.test(html) && html.includes(escapeHtml(MARKUP_TEXT)), 'the markup-shaped text, escaped as any text');
});

test('channel list preview: Picture for a picture as the last message', () => {
  const on = makeSandbox(true).win;
  const row = on._channelsRenderChannelRowForTest({ hash: 'Public', name: 'Public', lastSender: 'Bo', lastMessage: IM4_TEXT, messageCount: 3, lastActivityMs: Date.now() });
  assert.ok(row.includes('Bo: Picture'), row);
  const rowM = on._channelsRenderChannelRowMobileForTest({ hash: 'Public', name: 'Public', lastSender: 'Bo', lastMessage: IM4_TEXT, messageCount: 3, lastActivityMs: Date.now() });
  assert.ok(String(rowM).includes('Bo: Picture'), rowM);
  const off = makeSandbox(false).win;
  const rowOff = off._channelsRenderChannelRowForTest({ hash: 'Public', name: 'Public', lastSender: 'Bo', lastMessage: IM4_TEXT, messageCount: 3, lastActivityMs: Date.now() });
  assert.ok(!rowOff.includes('Bo: Picture'));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
