/* #2057: what Channels shows about a picture. Runs the real
 * public/channel-data.js, channel-picture.js, channels.js and the vendored
 * decoder in vm contexts.
 *
 *   - under the picture: "16 × 16 pixels · 3 colours · 41 bytes (IM4)" once
 *     opened, "41 bytes (IM4)" before (nothing decoded or loaded);
 *   - "On the air: 89 bytes, about 0.9 s each time it is sent on" with a link
 *     to Tools › What does a message cost?, from the message's airBytes and
 *     /api/config/client frameAirtimeMs (no formula in the page);
 *   - "Sent more than once, first <date time>" only when the very same packet
 *     was heard again more than an hour after its first reception;
 *   - "236× heard by 81 observers" in the meta line.
 *
 * Run: node test-channel-picture-details-2057.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const PUB = path.join(__dirname, 'public');
const VENDOR = path.join(PUB, 'vendor', 'mcoimg-meshmonitor-46a0d4b', 'mcoimg-meshmonitor.global.js');

// Real texts from the public channel #test (31 December).
const REAL = {
  eightA: 'im4:$PJ@wXX;2KT@"fcZTJfRa3i4;GNr5JI$6}.Mx;eUy{`/H9%g&LYf.%nfpZv;W!H4SR@P8Fxv?w~[(?7wPa/<IWWU?CwW>8+D2}8!YSN&o<E5dITUo#ts$i!wEWi{y99AA',
  eightB: 'im4:MOJ@wXX;2KT@"fcZTJfRa3i4;GNr5JI$6}.Mx;eUy{`/H9%g&LYf.%nfpZv;W!H4SR@P8Fxv?w~[(?7wPa/<IWWU?CwW>8+D2}8!YSN&o<E5dITUo#ts$i!wEWi{y99AA',
  three: 'im4:HcI@wX=*z3iw62;#AeAPBAY41dsL8LlBFs]diZJAC"~7AeVAA',
  two: 'im4:TaI@wXXXhH}Qt[#A5F*`4FAA',
};
const IM3_TEXT = 'im3:&(5B;<Gw?NCe(}TQ+C^R{IL0DaB'; // test-channel-picture.js's im3, 4 colours

// A frame airtime table as /api/config/client sends it: entry n = n * 10 ms,
// so 89 bytes are 890 ms ("about 0.9 s").
const TABLE = Array.from({ length: 256 }, (_, n) => n * 10);

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function pictureContext(opts) {
  opts = opts || {};
  const sb = { console, Map, Set, Promise, Object, Array, Math, Number, String, Error, JSON, RegExp, Date, Uint8Array, Uint8ClampedArray, TextDecoder };
  sb.window = sb;
  sb.globalThis = sb;
  sb.MC_CHANNEL_PICTURES = opts.enabled !== false;
  if (opts.table !== null) sb.MC_FRAME_AIRTIME_MS = opts.table || TABLE;
  vm.createContext(sb);
  for (const f of ['channel-data.js', 'channel-picture.js']) vm.runInContext(fs.readFileSync(path.join(PUB, f), 'utf8'), sb, { filename: f });
  if (opts.decoder) vm.runInContext(fs.readFileSync(VENDOR, 'utf8'), sb, { filename: 'mcoimg-meshmonitor.global.js' });
  return sb;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// channels.js in a sandbox, as test-channels-picture-1986.js runs it.
function channelsSandbox(opts) {
  opts = opts || {};
  const noop = () => {};
  const fakeEl = () => ({
    addEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    appendChild: noop, removeChild: noop, setAttribute: noop, getAttribute: () => null,
    textContent: '', innerHTML: '', style: {}, dataset: {}, scrollTop: 0, scrollHeight: 0,
  });
  const chMessagesEl = fakeEl();
  const doc = {
    readyState: 'complete', createElement: fakeEl, head: fakeEl(), body: fakeEl(), documentElement: fakeEl(),
    getElementById: (id) => (id === 'chMessages' ? chMessagesEl : null),
    querySelector: () => null, querySelectorAll: () => [], addEventListener: noop,
  };
  const win = {
    addEventListener: noop, matchMedia: () => ({ matches: false, addListener: noop, addEventListener: noop }),
    MC_CHANNEL_PICTURES: opts.enabled !== false, MC_FRAME_AIRTIME_MS: TABLE,
  };
  const ctx = {
    window: win, document: doc, console, Date, Math, JSON, Set, Map, Array, Object, Promise, Response: function () {}, Error, RegExp, Number, String,
    Uint8Array, Uint8ClampedArray, setTimeout, clearTimeout, setInterval, clearInterval,
    history: { replaceState: noop, pushState: noop }, location: { hash: '', href: '', pathname: '/' }, navigator: { userAgent: 'node' },
    RegionFilter: { getRegionParam: () => '' }, api: () => Promise.resolve({ messages: [] }), CLIENT_TTL: {}, registerPage: noop,
    truncate: (s, n) => (s.length > n ? s.slice(0, n) + '…' : s), formatHashHex: (h) => String(h), formatSecondsAgo: () => '1m',
    channelDisplayName: (c) => c && c.name, escapeHtml, getSenderColor: () => '#123456',
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }), btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
  };
  vm.createContext(ctx);
  for (const f of ['public/channel-data.js', 'public/channel-picture.js']) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  try { vm.runInContext(fs.readFileSync('public/channels.js', 'utf8'), ctx, { filename: 'channels.js' }); } catch (e) { /* render helpers only */ }
  return { win, chMessagesEl };
}

function renderMessages(messages, opts) {
  const { win, chMessagesEl } = channelsSandbox(opts);
  win._channelsSetStateForTest({ messages, selectedHash: '#test' });
  win._channelsRenderMessagesForTest();
  return chMessagesEl.innerHTML;
}

// The channels page itself, started by its init(): live receptions go through
// the socket handler init() registers (debouncedOnWS, called without the
// debounce), as the page's WebSocket delivers them, not through a test hook.
async function livePage(messages) {
  const noop = () => {};
  const els = {};
  const el = (id) => els[id] || (els[id] = {
    id, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, hidden: false,
    scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, removeEventListener: noop, appendChild: noop, removeChild: noop,
    setAttribute: noop, getAttribute: () => null, removeAttribute: noop, focus: noop,
    querySelector: (sel) => (id === 'app' || sel === '.ch-header-text' ? el(id + ' ' + sel) : null), querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0, width: 0, height: 0 }),
  });
  let socket = null, page = null;
  const win = {
    addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false, addListener: noop, addEventListener: noop }),
    MC_CHANNEL_PICTURES: true, MC_FRAME_AIRTIME_MS: TABLE,
  };
  const ctx = {
    window: win, console, Date, Math, JSON, Set, Map, Array, Object, Promise, Error, RegExp, Number, String, Uint8Array, Uint8ClampedArray,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, URLSearchParams,
    document: {
      readyState: 'complete', createElement: () => el('created'), getElementById: el, head: el('head'), body: el('body'),
      documentElement: el('html'), querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop,
    },
    history: { replaceState: noop, pushState: noop }, location: { hash: '', href: '', pathname: '/' }, navigator: { userAgent: 'node' },
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
    // No stored channel keys: the live batch has nothing to decrypt.
    ChannelDecrypt: { getStoredKeys: () => ({}), getLabels: () => ({}), getLabel: () => null },
    getHashParams: () => new URLSearchParams(), localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    RegionFilter: { init: noop, onChange: () => noop, offChange: noop, getRegionParam: () => '', getSelected: () => null },
    api: (p) => Promise.resolve(p.indexOf('/observers') === 0 ? { observers: [] } : { channels: [], messages: [] }),
    CLIENT_TTL: { observers: 120000, channels: 15000, channelMessages: 10000, nodeDetail: 10000 },
    invalidateApiCache: noop, onWS: noop, offWS: noop, debounce: (fn) => fn,
    debouncedOnWS: (fn) => { socket = fn; return fn; },
    registerPage: (name, mod) => { if (name === 'channels') page = mod; },
    truncate: (s, n) => (s.length > n ? s.slice(0, n) + '…' : s), formatHashHex: (h) => String(h), formatSecondsAgo: () => '1m', timeAgo: () => '1m ago',
    channelDisplayName: (c) => c && c.name, escapeHtml, getSenderColor: () => '#123456', ROLE_EMOJI: {}, ROLE_LABELS: {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }), btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
  };
  vm.createContext(ctx);
  for (const f of ['public/channel-data.js', 'public/channel-picture.js', 'public/channels.js']) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  const settle = () => new Promise((r) => setImmediate(r));
  await page.init(el('app'));
  await settle();
  win._channelsSetStateForTest({ messages, selectedHash: '#test', channels: [{ hash: '#test', name: '#test', messageCount: messages.length }] });
  win._channelsRenderMessagesForTest();
  return {
    win,
    // #2067: receptions of a message already shown update it in place
    // (channels.js patchMessages), which this string-only DOM cannot show;
    // the list is drawn again from the page's state here, and the browser
    // suites check the update in place.
    hear: async (msgs) => { socket(msgs); await settle(); await settle(); win._channelsRenderMessagesForTest(); },
    chunks: () => messageChunks(el('chMessages').innerHTML),
  };
}

// The meta line of a rendered message, as text.
function metaOf(chunk) {
  const m = /<div class="ch-msg-meta[^"]*">([\s\S]*?)<\/div>/.exec(chunk);
  return m ? m[1].replace(/<[^>]*>/g, '') : '';
}

// A reception of a #test text as the server broadcasts it (store.go).
function wsPacket(hash, text, observer, at, firstSeen) {
  return { type: 'packet', data: {
    id: 1, hash, observer_id: observer, observer_name: observer, first_seen: firstSeen, raw_hex: '1500' + '11' + 'ab'.repeat(86),
    packet: { observer_name: observer, observation_timestamp: at, raw_hex: '1500' + '11' + 'ab'.repeat(86) },
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: '#test', text: 'Bo: ' + text, path_len: 0 }, path: { hops: [] } },
  } };
}

// The rendered blocks of a list, one string per message (split at each message).
function messageChunks(html) { return html.split('<div class="ch-msg ch-message">').slice(1); }

console.log('\n=== #2057 picture details ===');

// ---- what it is ---------------------------------------------------------

test('sizeLabel: bytes and format before a press, "41 bytes (IM4)"', () => {
  const { ChannelPicture: CP } = pictureContext();
  assert.strictEqual(CP.sizeLabel(CP.detect(REAL.three)), '41 bytes (IM4)');
  assert.strictEqual(CP.sizeLabel(CP.detect(REAL.two)), '20 bytes (IM4)');
  assert.strictEqual(CP.sizeLabel(CP.detect(REAL.eightA)), '106 bytes (IM4)');
  assert.strictEqual(CP.sizeLabel(CP.detect(IM3_TEXT)), '22 bytes (IM3)');
  assert.strictEqual(CP.sizeLabel(CP.detect('im:ABCDEFGHijklmno')), '12 bytes (IM)');
});

test('decodeWith: the real #test pictures are 16 × 16 with 8, 8, 3 and 2 colours', () => {
  const sb = pictureContext({ decoder: true });
  const CP = sb.ChannelPicture, M = sb.MCOImgMeshMonitor;
  const got = ['eightA', 'eightB', 'three', 'two'].map((k) => {
    const pic = CP.decodeWith(M, CP.detect(REAL[k]));
    return [pic.width, pic.height, pic.colours];
  });
  assert.deepStrictEqual(got, [[16, 16, 8], [16, 16, 8], [16, 16, 3], [16, 16, 2]]);
});

test('decodeWith: an im3 picture counts its colours from its pixels', () => {
  const sb = pictureContext({ decoder: true });
  const pic = sb.ChannelPicture.decodeWith(sb.MCOImgMeshMonitor, sb.ChannelPicture.detect(IM3_TEXT));
  assert.strictEqual(pic.colours, 4);
});

test('detailsText: "16 × 16 pixels · 3 colours · 41 bytes (IM4)", one colour in the singular', () => {
  const { ChannelPicture: CP } = pictureContext();
  const info = CP.detect(REAL.three);
  assert.strictEqual(CP.detailsText(info, { width: 16, height: 16, colours: 3 }), '16 × 16 pixels · 3 colours · 41 bytes (IM4)');
  assert.strictEqual(CP.detailsText(info, { width: 8, height: 4, colours: 1 }), '8 × 4 pixels · 1 colour · 41 bytes (IM4)');
  // A count the page could not make is left out, never guessed.
  assert.strictEqual(CP.detailsText(info, { width: 16, height: 16, colours: null }), '16 × 16 pixels · 41 bytes (IM4)');
});

test('ariaLabel: a screen reader hears the size and the colours', () => {
  const { ChannelPicture: CP } = pictureContext();
  const label = CP.ariaLabel('Bo', CP.detect(REAL.three), { width: 16, height: 16, colours: 3, captions: [] });
  assert.strictEqual(label, 'Picture from Bo, 16 × 16 pixels, 3 colours, 41 bytes');
});

// The colours a figure or a line of text is painted in, as the decoder paints
// them: no edge blending counts, and the background counts while it shows.
function doc(figures, background) {
  // Palette profile 2 is the decoder's fixed 8-colour profile; local index
  // 0 and 1 are two of its colours.
  return { mode: 'mixed', width: 16, height: 16, paletteProfile: 2, palette: [0, 2, 5], background, initialStyle: { fill: null, stroke: 1, strokeWidth: 1 }, figures };
}
const style = (fill, stroke) => ({ fill, stroke, strokeWidth: 1 });
const pt = (x, y) => ({ x, y });

test('colours of figures and text: the colours painted, not the blended edges', () => {
  const sb = pictureContext({ decoder: true });
  const CP = sb.ChannelPicture, M = sb.MCOImgMeshMonitor;
  // Background colour 0; a rectangle filled with 1 and outlined with 2; text in 2.
  const d = doc([
    { kind: 'rect', first: pt(2, 2), second: pt(12, 12), third: pt(12, 2), style: style(1, 2) },
    { kind: 'text', origin: pt(0, 13), width: 16, fontSize: 3, align: 0, text: 'Hi', style: style(null, 2) },
  ], 0);
  assert.strictEqual(CP.v4Colours(M, d), 3);
  // Text alone on a transparent picture: transparent and the text colour.
  assert.strictEqual(CP.v4Colours(M, doc([{ kind: 'text', origin: pt(0, 0), width: 16, fontSize: 4, align: 0, text: 'Hi', style: style(null, 1) }], null)), 2);
  // A figure drawn in the background's own colour adds nothing.
  assert.strictEqual(CP.v4Colours(M, doc([{ kind: 'line', start: pt(0, 0), end: pt(15, 15), style: style(null, 0) }], 0)), 1);
});

test('colours of a raster: the background counts only where it shows', () => {
  const sb = pictureContext({ decoder: true });
  const CP = sb.ChannelPicture, M = sb.MCOImgMeshMonitor;
  const px = (w, h, f) => { const a = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) a.set(f(i), i * 4); return a; };
  const red = [255, 0, 0, 255], blue = [0, 0, 255, 255], none = [0, 0, 0, 0];
  const full = { kind: 'raster', x: 0, y: 0, width: 16, height: 16, rgba: px(16, 16, (i) => (i % 2 ? red : blue)) };
  assert.strictEqual(CP.v4Colours(M, doc([full], 0)), 2, 'covered background');
  const holed = { kind: 'raster', x: 0, y: 0, width: 16, height: 16, rgba: px(16, 16, (i) => (i === 5 ? none : red)) };
  assert.strictEqual(CP.v4Colours(M, doc([holed], 0)), 2, 'one transparent pixel shows the background');
  assert.strictEqual(CP.v4Colours(M, doc([holed], null)), 2, 'or the transparency');
  const small = { kind: 'raster', x: 4, y: 4, width: 2, height: 2, rgba: px(2, 2, () => red) };
  assert.strictEqual(CP.v4Colours(M, doc([small], null)), 2, 'a small raster leaves the transparency around it');
});

test('colours: a rectangle that reaches every edge with its stroke hides what is under it', () => {
  const sb = pictureContext({ decoder: true });
  const CP = sb.ChannelPicture, M = sb.MCOImgMeshMonitor;
  // Cells 0..15: the outline runs through the edge cells' centres, and a
  // stroke of width 1 reaches the picture's edge.
  const full = (fill, stroke) => ({ kind: 'rect', first: pt(0, 0), second: pt(15, 15), third: pt(15, 0), style: style(fill, stroke) });
  assert.strictEqual(CP.v4Colours(M, doc([full(1, 2)], 0)), 2, 'fill and stroke over the background: 2, not 3');
  assert.strictEqual(CP.v4Colours(M, doc([full(1, 2)], null)), 2, 'and over transparency');
  const line = { kind: 'line', start: pt(0, 0), end: pt(15, 15), style: style(null, 2) };
  assert.strictEqual(CP.v4Colours(M, doc([line, full(1, 1)], 0)), 1, 'a line and the background under it are hidden');
  assert.strictEqual(CP.v4Colours(M, doc([full(1, 1), line], 0)), 2, 'a line drawn after it shows');
  const px = (w, h, f) => { const a = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) a.set(f(i), i * 4); return a; };
  const raster = (x, y, n, rgba) => ({ kind: 'raster', x, y, width: n, height: n, rgba: px(n, n, () => rgba) });
  assert.strictEqual(CP.v4Colours(M, doc([raster(0, 0, 16, [255, 0, 0, 255]), full(1, 2)], 0)), 2, 'a raster under it is hidden');
  assert.strictEqual(CP.v4Colours(M, doc([full(1, 2), raster(4, 4, 2, [255, 0, 0, 255])], 0)), 3, 'a raster on top of it shows');
  // Not covering: a fill alone stops half a cell short of the edges, an
  // outline alone leaves the inside, a rectangle a cell in leaves a border,
  // and a rectangle drawn past the edges (coordinates may lie beyond them)
  // covers without a stroke.
  assert.strictEqual(CP.v4Colours(M, doc([full(1, null)], 0)), 2, 'fill alone: the background shows at the edges');
  assert.strictEqual(CP.v4Colours(M, doc([full(null, 2)], 0)), 2, 'outline alone: the background shows inside');
  assert.strictEqual(CP.v4Colours(M, doc([{ kind: 'rect', first: pt(1, 1), second: pt(14, 14), third: pt(14, 1), style: style(1, 2) }], 0)), 3, 'a cell in');
  assert.strictEqual(CP.v4Colours(M, doc([{ kind: 'rect', first: pt(-1, -1), second: pt(16, 16), third: pt(16, -1), style: style(1, null) }], 0)), 1, 'past the edges');
  // A closed path along the same corners covers like a rectangle; an open
  // one leaves one side without a stroke, and a crossed one is no rectangle.
  const pathOf = (closed, pts) => ({ kind: 'path', closed, points: pts, style: style(1, 2) });
  assert.strictEqual(CP.v4Colours(M, doc([pathOf(true, [pt(0, 0), pt(15, 0), pt(15, 15), pt(0, 15)])], 0)), 2, 'closed path');
  assert.strictEqual(CP.v4Colours(M, doc([pathOf(false, [pt(0, 0), pt(15, 0), pt(15, 15), pt(0, 15)])], 0)), 3, 'open path');
  assert.strictEqual(CP.v4Colours(M, doc([pathOf(true, [pt(0, 0), pt(15, 15), pt(15, 0), pt(0, 15)])], 0)), 3, 'crossed path');
});

test('colours: of several covering rectangles only the last one and what follows it count (#2120)', () => {
  const sb = pictureContext({ decoder: true });
  const CP = sb.ChannelPicture, M = sb.MCOImgMeshMonitor;
  const full = (fill, stroke) => ({ kind: 'rect', first: pt(0, 0), second: pt(15, 15), third: pt(15, 0), style: style(fill, stroke) });
  const line = (c) => ({ kind: 'line', start: pt(0, 0), end: pt(15, 15), style: style(null, c) });
  const px = (n, rgba) => { const a = new Uint8ClampedArray(n * n * 4); for (let i = 0; i < n * n; i++) a.set(rgba, i * 4); return a; };
  const raster = { kind: 'raster', x: 0, y: 0, width: 16, height: 16, rgba: px(16, [255, 0, 0, 255]) };
  assert.strictEqual(CP.v4Colours(M, doc([full(1, 1), line(2), full(1, 1)], 0)), 1, 'what lies between two covers is hidden');
  assert.strictEqual(CP.v4Colours(M, doc([line(2), full(1, 1), raster, full(2, 2), line(0)], 0)), 2, 'the last cover and the line after it');
});

// ---- what it costs ------------------------------------------------------

test('airtimeText: about one decimal of a second, whole seconds from 10 s', () => {
  const { ChannelPicture: CP } = pictureContext();
  assert.strictEqual(CP.airtimeText(890), '0.9 s');
  assert.strictEqual(CP.airtimeText(1234), '1.2 s');
  assert.strictEqual(CP.airtimeText(12345), '12 s');
  assert.strictEqual(CP.airtimeText(40), '0.04 s');
});

test('factsHtml: "On the air: 89 bytes, about 0.9 s each time it is sent on · What does it cost?"', () => {
  const { ChannelPicture: CP } = pictureContext();
  const html = CP.factsHtml({ airBytes: 89 });
  const text = html.replace(/<[^>]+>/g, '');
  assert.strictEqual(text, 'On the air: 89 bytes, about 0.9 s each time it is sent on · What does it cost?');
  assert.ok(/<a href="#\/tools\/message-cost"[^>]*>What does it cost\?<\/a>/.test(html), html);
});

test('factsHtml: without the table or past it, the bytes alone; without airBytes, nothing', () => {
  assert.strictEqual(pictureContext({ table: null }).ChannelPicture.factsHtml({ airBytes: 89 }).replace(/<[^>]+>/g, ''), 'On the air: 89 bytes · What does it cost?');
  assert.strictEqual(pictureContext().ChannelPicture.factsHtml({ airBytes: 300 }).replace(/<[^>]+>/g, ''), 'On the air: 300 bytes · What does it cost?');
  assert.strictEqual(pictureContext().ChannelPicture.factsHtml({}), '');
  assert.strictEqual(pictureContext().ChannelPicture.factsHtml({ airBytes: 'x<b>' }), '', 'not a number: nothing');
});

// ---- sent more than once ------------------------------------------------

test('resentFirst: only a reception more than an hour after the first', () => {
  const { ChannelPicture: CP } = pictureContext();
  assert.strictEqual(CP.RESENT_AFTER_MS, 60 * 60 * 1000);
  const first = '2026-12-22T10:00:00Z';
  assert.strictEqual(CP.resentFirst(first, '2026-12-31T12:00:00Z').toISOString(), '2026-12-22T10:00:00.000Z');
  assert.strictEqual(CP.resentFirst(first, '2026-12-22T10:04:00Z'), null, 'a few minutes: the mesh repeating');
  assert.strictEqual(CP.resentFirst(first, '2026-12-22T11:00:00Z'), null, 'an hour exactly');
  assert.ok(CP.resentFirst(first, '2026-12-22T11:00:01Z'));
  assert.strictEqual(CP.resentFirst(null, '2026-12-31T12:00:00Z'), null);
  assert.strictEqual(CP.resentFirst(first, 'not a time'), null);
});

test('factsHtml: "Sent more than once, first <date time>" only when it was', () => {
  const { ChannelPicture: CP } = pictureContext();
  const first = new Date('2026-12-22T10:00:00Z');
  const when = first.toLocaleDateString() + ' ' + first.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const resent = CP.factsHtml({ airBytes: 89, firstSeen: '2026-12-22T10:00:00Z', lastHeard: '2026-12-31T12:00:00Z' });
  assert.ok(resent.replace(/<[^>]+>/g, '|').includes('Sent more than once, first ' + escapeHtml(when)), resent);
  const once = CP.factsHtml({ airBytes: 89, firstSeen: '2026-12-22T10:00:00Z', lastHeard: '2026-12-22T10:03:00Z' });
  assert.ok(!once.includes('Sent more than once'), once);
});

test('factsFromWS: a live packet\'s frame length, first reception and this reception', () => {
  const { ChannelPicture: CP } = pictureContext();
  const f = CP.factsFromWS({ raw_hex: 'ab'.repeat(89), first_seen: '2026-12-22T10:00:00Z', packet: { observation_timestamp: '2026-12-31T12:00:00Z' } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(f)), { airBytes: 89, firstSeen: '2026-12-22T10:00:00Z', lastHeard: '2026-12-31T12:00:00Z' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(CP.factsFromWS({ packet: { raw_hex: 'ab'.repeat(41) } }))), { airBytes: 41, firstSeen: null, lastHeard: null });
  assert.strictEqual(CP.factsFromWS({ raw_hex: 'xyz' }).airBytes, null, 'not hex: no length');
});

// ---- in the bubble ------------------------------------------------------

test('blockHtml: before a press the line holds bytes, format and airtime; nothing is decoded or loaded', () => {
  const { ChannelPicture: CP } = pictureContext();
  CP.beginRender();
  const html = CP.blockHtml(CP.detect(REAL.three), 'h1', 'Bo', { airBytes: 89, firstSeen: '2026-12-22T10:00:00Z', lastHeard: '2026-12-31T12:00:00Z' });
  assert.ok(html.includes('41 bytes (IM4)'), html);
  assert.ok(html.includes('On the air: 89 bytes, about 0.9 s each time it is sent on'), html);
  assert.ok(html.includes('Sent more than once, first '), html);
  assert.ok(!html.includes('pixels') && !html.includes('colour'), 'pixels and colours need the decoder');
  assert.strictEqual(CP._stats.loads, 0);
  assert.strictEqual(CP._stats.decodes, 0);
});

test('blockHtml: an unsupported format keeps its cost lines', () => {
  const { ChannelPicture: CP } = pictureContext();
  CP.beginRender();
  const html = CP.blockHtml(CP.detect('im:ABCDEFGHijklmno'), 'h3', 'Cy', { airBytes: 30 });
  assert.ok(html.includes('Unsupported picture format') && html.includes('12 bytes (IM)') && html.includes('On the air: 30 bytes'), html);
});

// ---- in the message list (channels.js) ----------------------------------

test('meta line: a picture says "236× heard by 81 observers", on one line', () => {
  const html = renderMessages([
    { sender: 'Ann', text: REAL.three, timestamp: '2026-12-31T12:00:00Z', packetHash: 'a1', repeats: 236, observerCount: 81, observers: ['O1'] },
    { sender: 'Bo', text: REAL.two, timestamp: '2026-12-31T12:01:00Z', packetHash: 'a2', repeats: 4, observerCount: 1, observers: ['O1'] },
    { sender: 'Cy', text: REAL.two, timestamp: '2026-12-31T12:02:00Z', packetHash: 'a3', repeats: 1, observerCount: 1, observers: ['O1'] },
  ]);
  const [a, b, c] = messageChunks(html);
  assert.ok(a.includes('<span class="ch-meta-heard">236× heard by 81 observers</span>') && !a.includes(' · 81 observers'), a);
  assert.ok(b.includes('4× heard by 1 observer<') && !b.includes('1 observers'), b);
  assert.ok(!c.includes('heard'), 'heard once: nothing, as before');
});

test('meta line: an ordinary message, and a picture without a count, keep the old text', () => {
  const [a, b, c, d] = messageChunks(renderMessages([
    { sender: 'Ann', text: 'hi', timestamp: '2026-12-31T12:00:00Z', packetHash: 'a1', repeats: 236, observerCount: 81, observers: ['O1'] },
    { sender: 'Bo', text: 'yo', timestamp: '2026-12-31T12:01:00Z', packetHash: 'a2', repeats: 3, observers: ['O1', 'O2'] },
    { sender: 'Cy', text: REAL.three, timestamp: '2026-12-31T12:02:00Z', packetHash: 'a3', repeats: 3, observers: ['O1', 'O2'] },
    { sender: 'Di', text: REAL.three, timestamp: '2026-12-31T12:03:00Z', packetHash: 'a4', repeats: 3, observerCount: 'x<b>', observers: ['O1'] },
  ]));
  assert.ok(a.includes('236× heard') && !a.includes('heard by') && !a.includes('observers'), a);
  assert.ok(b.includes('3× heard · 2 observers'), b);
  assert.ok(c.includes('3× heard · 2 observers') && !c.includes('heard by'), c);
  assert.ok(d.includes('3× heard') && !d.includes('heard by') && !d.includes('x<b>'), d);
});

test('a picture message: the cost line from airBytes and the table; sent again much later says so', () => {
  const html = renderMessages([
    { sender: 'Bo', text: REAL.three, timestamp: '2026-12-31T12:00:00Z', first_seen: '2026-12-22T10:00:00Z', packetHash: 'p1', repeats: 236, observerCount: 81, airBytes: 89 },
    { sender: 'Bo', text: REAL.two, timestamp: '2026-12-31T12:03:00Z', first_seen: '2026-12-31T12:00:00Z', packetHash: 'p2', repeats: 5, observerCount: 3, airBytes: 68 },
  ]);
  const [a, b] = messageChunks(html);
  assert.ok(a.includes('41 bytes (IM4)') && a.includes('On the air: 89 bytes, about 0.9 s each time it is sent on'), a);
  assert.ok(a.includes('href="#/tools/message-cost"'), a);
  assert.ok(a.includes('Sent more than once, first '), a);
  assert.ok(a.includes('236× heard by 81 observers'), a);
  assert.ok(b.includes('20 bytes (IM4)') && b.includes('On the air: 68 bytes, about 0.7 s') && !b.includes('Sent more than once'), b);
});

test('the same picture sent as two messages: two blocks, neither "sent more than once"', () => {
  const html = renderMessages([
    { sender: 'Ann', text: REAL.eightA, timestamp: '2026-12-31T12:00:00Z', first_seen: '2026-12-31T12:00:00Z', packetHash: 'e1', airBytes: 150 },
    { sender: 'Ann', text: REAL.eightB, timestamp: '2026-12-31T13:30:00Z', first_seen: '2026-12-31T13:30:00Z', packetHash: 'e2', airBytes: 150 },
  ]);
  const chunks = messageChunks(html);
  assert.strictEqual(chunks.length, 2);
  for (const c of chunks) {
    assert.ok(c.includes('106 bytes (IM4)') && c.includes('data-ch-pic-show'), c);
    assert.ok(!c.includes('Sent more than once'), 'pictures are not compared with each other');
  }
});

test('a live picture compares the server\'s times only, never this page\'s clock', () => {
  const [a, b, c] = messageChunks(renderMessages([
    // Came in live: timestamp is this page's clock, hours after first_seen.
    { sender: 'Bo', text: REAL.three, timestamp: '2026-12-31T15:00:00Z', first_seen: '2026-12-31T12:00:00Z', lastHeard: '2026-12-31T12:00:01Z', packetHash: 'l1', airBytes: 89, _liveObservers: true },
    { sender: 'Bo', text: REAL.two, timestamp: '2026-12-31T15:00:00Z', first_seen: '2026-12-31T12:00:00Z', packetHash: 'l2', airBytes: 68, _liveObservers: true },
    // Loaded, then heard again live days later.
    { sender: 'Bo', text: REAL.three, timestamp: '2026-12-22T10:01:00Z', first_seen: '2026-12-22T10:00:00Z', lastHeard: '2026-12-31T12:00:00Z', packetHash: 'l3', airBytes: 89 },
  ]));
  assert.ok(!a.includes('Sent more than once') && !b.includes('Sent more than once'), a + b);
  assert.ok(c.includes('Sent more than once'), c);
});

test('a loaded picture heard again live: the plain "N× heard", never a count that may be wrong', async () => {
  // The list names one observer of a loaded message and counts the rest:
  // whether a live reception comes from a new observer cannot be told.
  const page = await livePage([
    { sender: 'Bo', text: REAL.three, timestamp: '2026-12-31T12:00:00Z', first_seen: '2026-12-31T11:59:00Z', packetHash: 'h3', repeats: 3, observerCount: 3, observers: ['O1'], airBytes: 89 },
    { sender: 'Bo', text: 'hello', timestamp: '2026-12-31T12:01:00Z', first_seen: '2026-12-31T12:01:00Z', packetHash: 'ht', repeats: 3, observerCount: 3, observers: ['O1'] },
  ]);
  assert.ok(page.chunks()[0].includes('3× heard by 3 observers'), 'loaded: the server\'s count');
  await page.hear([wsPacket('h3', REAL.three, 'O9', '2026-12-31T12:05:00Z', '2026-12-31T11:59:00Z')]);
  let [pic] = page.chunks();
  assert.ok(/ · 4× heard · /.test(metaOf(pic)) && !/heard by|observer/.test(metaOf(pic)), 'a new name: ' + metaOf(pic));
  await page.hear([wsPacket('h3', REAL.three, 'O1', '2026-12-31T12:06:00Z', '2026-12-31T11:59:00Z')]);
  [pic] = page.chunks();
  assert.ok(/ · 5× heard · /.test(metaOf(pic)) && !/heard by|observer/.test(metaOf(pic)), 'the one known name: ' + metaOf(pic));
  // An ordinary message keeps its old meta line.
  await page.hear([wsPacket('ht', 'hello', 'O9', '2026-12-31T12:07:00Z', '2026-12-31T12:01:00Z')]);
  assert.ok(page.chunks()[1].includes('4× heard · 2 observers'), page.chunks()[1]);
  // A message that came in live counts the observers this page saw.
  await page.hear([wsPacket('hn', REAL.two, 'O1', '2026-12-31T12:08:00Z', '2026-12-31T12:08:00Z'), wsPacket('hn', REAL.two, 'O2', '2026-12-31T12:08:05Z', '2026-12-31T12:08:00Z')]);
  assert.ok(page.chunks()[2].includes('2× heard by 2 observers'), page.chunks()[2]);
});

test('a loaded picture heard again over an hour after its first reception says "Sent more than once" at once', async () => {
  const page = await livePage([
    { sender: 'Bo', text: REAL.two, timestamp: '2026-12-31T10:04:00Z', first_seen: '2026-12-31T10:00:00Z', packetHash: 'h2', repeats: 2, observerCount: 2, observers: ['O1'], airBytes: 68 },
  ]);
  assert.ok(!page.chunks()[0].includes('Sent more than once'), 'four minutes apart');
  await page.hear([wsPacket('h2', REAL.two, 'O3', '2026-12-31T11:00:00Z', '2026-12-31T10:00:00Z')]);
  assert.ok(!page.chunks()[0].includes('Sent more than once'), 'exactly an hour later');
  await page.hear([wsPacket('h2', REAL.two, 'O3', '2026-12-31T11:00:01Z', '2026-12-31T10:00:00Z')]);
  const [pic] = page.chunks();
  const first = new Date('2026-12-31T10:00:00Z');
  assert.ok(pic.includes('Sent more than once, first ' + first.toLocaleDateString() + ' ' + first.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), pic);
  assert.ok(/ · 4× heard · /.test(metaOf(pic)), metaOf(pic));
});

test('channelPictures off: no picture lines, the text as before', () => {
  const html = renderMessages([
    { sender: 'Bo', text: REAL.three, timestamp: '2026-12-31T12:00:00Z', first_seen: '2026-12-22T10:00:00Z', packetHash: 'p1', repeats: 2, observerCount: 2, airBytes: 89 },
  ], { enabled: false });
  assert.ok(!html.includes('On the air') && !html.includes('Sent more than once') && !html.includes('data-ch-pic'), html);
  assert.ok(html.includes(escapeHtml(REAL.three)) || html.includes(REAL.three));
});

test('a sender or text shaped like markup never reaches the cost lines as markup', () => {
  const html = renderMessages([
    { sender: '<img src=x>', text: REAL.three, timestamp: '2026-12-31T12:00:00Z', first_seen: '<b>x</b>', packetHash: 'p1', airBytes: '<i>89</i>' },
  ]);
  assert.ok(!/<img|<b>|<i>/.test(html), html);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
