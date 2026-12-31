/* #2067: what each channel message cost on the air, at least. Runs the real
 * public/message-airtime.js, channel-data.js, channel-picture.js and
 * channels.js in vm contexts.
 *
 *   - the figure: relayCount × the time on air of relayFrameBytes from
 *     /api/config/client frameAirtimeMs, each sending at the lower edge of
 *     its whole-millisecond entry, rounded down: always "at least";
 *   - the meta line: "airtime at least 189 s" (one decimal under 10 s),
 *     "airtime: no repeater identified" without one, nothing without the
 *     fields;
 *   - under a picture: "Airtime: at least 200 s in all, sent on by at least
 *     136 repeaters · What does it cost?", the frame's bytes on the size line;
 *   - one explanation for both, with a link to Tools › What does a message
 *     cost?;
 *   - live: through the socket handler init() registers (debouncedOnWS,
 *     called without the debounce), as the page's WebSocket delivers them: a
 *     new message starts with its first reception's count, a later reception
 *     raises it to the store's count (never lowers it), a reception without
 *     the fields takes the figure away until the next load; receptions of a
 *     message already shown do not redraw the list.
 *
 * Run: node test-2067-message-airtime.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const PUB = path.join(__dirname, 'public');
// A frame airtime table as /api/config/client sends it: entry n = n * 10 ms,
// so a 147-byte frame is 1,470 ms.
const TABLE = Array.from({ length: 256 }, (_, n) => n * 10);
const PIC = 'im4:HcI@wX=*z3iw62;#AeAPBAY41dsL8LlBFs]diZJAC"~7AeVAA'; // a real #test picture, 41 bytes

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function airtimeContext(table) {
  const sb = { console, Math, Number, String, Array, Object, isFinite };
  sb.window = sb;
  if (table !== null) sb.MC_FRAME_AIRTIME_MS = table || TABLE;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(PUB, 'message-airtime.js'), 'utf8'), sb, { filename: 'message-airtime.js' });
  return sb.MessageAirtime;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const text = (html) => html.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// The channels page, started by its init(), in a sandbox with an element per
// id; live receptions go through the socket handler init() registers.
async function livePage(messages) {
  const noop = () => {};
  const els = {};
  const el = (id) => els[id] || (els[id] = {
    id, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, hidden: false,
    scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop, removeEventListener: noop, appendChild: noop, removeChild: noop, contains: () => false,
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
    window: win, console, Date, Math, JSON, Set, Map, Array, Object, Promise, Error, RegExp, Number, String, Uint8Array, Uint8ClampedArray, isFinite,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, URLSearchParams,
    document: {
      readyState: 'complete', createElement: () => el('created'), getElementById: el, head: el('head'), body: el('body'),
      documentElement: el('html'), querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop,
    },
    history: { replaceState: noop, pushState: noop }, location: { hash: '', href: '', pathname: '/' }, navigator: { userAgent: 'node' },
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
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
  win.window = win;
  vm.createContext(ctx);
  for (const f of ['public/message-airtime.js', 'public/channel-data.js', 'public/channel-picture.js', 'public/channels.js']) {
    vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  }
  const settle = () => new Promise((r) => setImmediate(r));
  await page.init(el('app'));
  await settle();
  win._channelsSetStateForTest({ messages, selectedHash: '#dk', channels: [{ hash: '#dk', name: '#dk', messageCount: messages.length }] });
  win._channelsRenderMessagesForTest();
  return {
    win,
    html: () => el('chMessages').innerHTML,
    hear: async (msgs) => { socket(msgs); await settle(); await settle(); },
    state: () => win._channelsGetStateForTest().messages,
  };
}

// A reception of a #dk text as the server broadcasts it (store.go): relay
// count and frame on both levels, as setLiveRelayFields puts them.
function wsPacket(hash, body, observer, relays, frame) {
  const pkt = { observer_name: observer, raw_hex: '1502aabb' + 'cd'.repeat(80) };
  const data = { id: 7, hash, observer_id: observer, observer_name: observer, raw_hex: pkt.raw_hex, packet: pkt,
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: '#dk', text: body, path_len: 2 } } };
  if (relays !== undefined) {
    data.relay_count = pkt.relay_count = relays;
    data.relay_frame_bytes = pkt.relay_frame_bytes = frame;
  }
  return { type: 'packet', data };
}

function metaOf(html, sender) {
  const i = html.indexOf('>' + sender + '<');
  assert.ok(i >= 0, sender + ' not rendered');
  const m = /<div class="ch-msg-meta[^"]*">([\s\S]*?)<\/div>/.exec(html.slice(i));
  return m ? text(m[1]) : '';
}

console.log('\n=== #2067 message airtime ===');

// ---- the figure ---------------------------------------------------------

test('figure: repeaters × one sending at the lower edge of its table entry', () => {
  const MA = airtimeContext();
  const f = MA.figure({ relayCount: 136, relayFrameBytes: 147 });
  assert.strictEqual(f.relays, 136);
  assert.strictEqual(f.perSendMs, 1470);
  assert.strictEqual(f.totalMs, 136 * 1469.5);
});

test('figure: none without both fields, with a bad value, or without the table', () => {
  const MA = airtimeContext();
  for (const m of [null, {}, { relayCount: 3 }, { relayFrameBytes: 100 }, { relayCount: -1, relayFrameBytes: 100 },
    { relayCount: 1.5, relayFrameBytes: 100 }, { relayCount: '3', relayFrameBytes: 100 }, { relayCount: 3, relayFrameBytes: 0 },
    { relayCount: 3, relayFrameBytes: 256 }]) {
    assert.strictEqual(MA.figure(m), null, JSON.stringify(m));
  }
  assert.strictEqual(airtimeContext(null).figure({ relayCount: 3, relayFrameBytes: 100 }), null);
  assert.strictEqual(airtimeContext([0, 'x']).figure({ relayCount: 3, relayFrameBytes: 1 }), null);
});

test('secondsAtLeast: rounded down, one decimal under 10 s', () => {
  const MA = airtimeContext();
  assert.strictEqual(MA.secondsAtLeast(189999), '189 s');
  assert.strictEqual(MA.secondsAtLeast(10000), '10 s');
  assert.strictEqual(MA.secondsAtLeast(9999), '9.9 s');
  assert.strictEqual(MA.secondsAtLeast(1469.5), '1.4 s');
  assert.strictEqual(MA.secondsAtLeast(0), '0.0 s');
});

test('metaText: "airtime at least 189 s"; no repeater identified says so', () => {
  const MA = airtimeContext();
  assert.strictEqual(MA.metaText(MA.figure({ relayCount: 129, relayFrameBytes: 147 })), 'airtime at least 189 s');
  assert.strictEqual(MA.metaText(MA.figure({ relayCount: 3, relayFrameBytes: 147 })), 'airtime at least 4.4 s');
  assert.strictEqual(MA.metaText(MA.figure({ relayCount: 0, relayFrameBytes: 147 })), 'airtime: no repeater identified');
});

test('pictureText: the issue\'s line, "at least" on both numbers', () => {
  const MA = airtimeContext();
  assert.strictEqual(MA.pictureText(MA.figure({ relayCount: 136, relayFrameBytes: 148 })),
    'Airtime: at least 201 s in all, sent on by at least 136 repeaters');
  assert.strictEqual(MA.pictureText(MA.figure({ relayCount: 1, relayFrameBytes: 148 })),
    'Airtime: at least 1.4 s in all, sent on by at least 1 repeater');
  assert.strictEqual(MA.pictureText(MA.figure({ relayCount: 0, relayFrameBytes: 148 })), 'Airtime: no repeater identified');
});

test('buttons: real buttons that say what they open', () => {
  const MA = airtimeContext();
  const fig = MA.figure({ relayCount: 129, relayFrameBytes: 147 });
  const meta = MA.metaHtml(fig);
  assert.match(meta, /^<button type="button" class="ch-airtime-btn" data-airtime-explain aria-expanded="false" aria-controls="chAirtimeExplain">airtime at least 189 s<\/button>$/);
  assert.match(MA.pictureHtml(fig), /sent on by at least 129 repeaters · <button type="button" class="ch-airtime-btn"[^>]*>What does it cost\?<\/button><\/div>$/);
});

test('explanation: one text, at least, what is left out, a link to the cost page', () => {
  const MA = airtimeContext();
  const t = MA.explanationHtml(MA.figure({ relayCount: 129, relayFrameBytes: 147 }));
  assert.ok(t.indexOf('<a href="#/tools/message-cost">What does a message cost?</a>') >= 0);
  const plain = text(t);
  assert.ok(plain.indexOf('Airtime at least 189 s.') === 0, plain);
  assert.ok(plain.indexOf('at least 129 repeaters') > 0);
  assert.ok(plain.indexOf('about 1.5 s on the air') > 0, plain);
  assert.ok(plain.indexOf('147 bytes') > 0);
  assert.ok(/sender's own sending are not counted/.test(plain), plain);
  assert.ok(!/<script|style=|color/i.test(t), 'neutral: no colours');
  const zero = text(MA.explanationHtml(MA.figure({ relayCount: 0, relayFrameBytes: 147 })));
  assert.ok(zero.indexOf('No repeater identified.') === 0, zero);
});

test('liveFields: from either level; none unless both are counts', () => {
  const MA = airtimeContext();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(MA.liveFields({ relay_count: 4, relay_frame_bytes: 99 }))), { relayCount: 4, relayFrameBytes: 99 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(MA.liveFields({ packet: { relay_count: 0, relay_frame_bytes: 99 } }))), { relayCount: 0, relayFrameBytes: 99 });
  assert.strictEqual(MA.liveFields({ relay_count: 4 }), null);
  assert.strictEqual(MA.liveFields({}), null);
  assert.strictEqual(MA.liveFields(null), null);
});

test('grow: up to the store\'s count, never down; without the fields, no figure', () => {
  const MA = airtimeContext();
  const m = { relayCount: 10, relayFrameBytes: 100 };
  assert.strictEqual(MA.grow(m, { relayCount: 10, relayFrameBytes: 100 }), false);
  assert.strictEqual(m.relayCount, 10, 'the same count again is the same count, not twice');
  assert.strictEqual(MA.grow(m, { relayCount: 7, relayFrameBytes: 100 }), false);
  assert.strictEqual(m.relayCount, 10);
  assert.strictEqual(MA.grow(m, { relayCount: 14, relayFrameBytes: 100 }), true);
  assert.strictEqual(m.relayCount, 14);
  assert.strictEqual(MA.grow(m, null), true);
  assert.strictEqual(MA.figure(m), null);
  assert.strictEqual(MA.grow(m, null), false);
  const fresh = {};
  assert.strictEqual(MA.grow(fresh, { relayCount: 2, relayFrameBytes: 80 }), true);
  assert.strictEqual(fresh.relayFrameBytes, 80);
});

// ---- the page -----------------------------------------------------------

const loaded = () => [
  { sender: 'Ann', text: 'hello', packetHash: 'aa01', repeats: 3, observers: ['O1'], hops: 2, timestamp: '2026-12-31T12:00:00Z', relayCount: 129, relayFrameBytes: 147 },
  { sender: 'Bo', text: 'quiet', packetHash: 'aa02', repeats: 1, observers: ['O1'], hops: 0, timestamp: '2026-12-31T12:01:00Z', relayCount: 0, relayFrameBytes: 60 },
  { sender: 'Cy', text: 'old', packetHash: 'aa03', repeats: 1, observers: ['O1'], hops: 1, timestamp: '2026-12-31T12:02:00Z' },
  { sender: 'Di', text: PIC, packetHash: 'aa04', repeats: 2, observers: ['O1'], hops: 1, timestamp: '2026-12-31T12:03:00Z', airBytes: 89, relayCount: 136, relayFrameBytes: 148 },
  { sender: 'Ed', text: PIC, packetHash: 'aa05', repeats: 1, observers: ['O1'], hops: 1, timestamp: '2026-12-31T12:04:00Z', airBytes: 89 },
];

test('meta line: the figure after the hops; none without it; a picture has it under the picture', async () => {
  const p = await livePage(loaded());
  const html = p.html();
  assert.ok(/3× heard · 2 hops · airtime at least 189 s · /.test(metaOf(html, 'Ann')), metaOf(html, 'Ann'));
  assert.ok(metaOf(html, 'Bo').indexOf('airtime: no repeater identified') > 0, metaOf(html, 'Bo'));
  assert.ok(metaOf(html, 'Cy').indexOf('airtime') < 0, 'no figure without the fields');
  assert.ok(metaOf(html, 'Di').indexOf('airtime') < 0, 'a picture says it under the picture');
  assert.ok(html.indexOf('data-msg-hash="aa01"') > 0, 'messages are found again by their hash');
});

test('picture: the airtime line replaces "On the air"; the bytes move to the size line', async () => {
  const p = await livePage(loaded());
  const html = p.html();
  const di = html.slice(html.indexOf('>Di<'), html.indexOf('>Ed<'));
  assert.ok(text(di).indexOf('41 bytes (IM4) · 89 bytes on the air') >= 0, text(di));
  assert.ok(text(di).indexOf('Airtime: at least 201 s in all, sent on by at least 136 repeaters · What does it cost?') >= 0, text(di));
  assert.ok(di.indexOf('On the air:') < 0);
  // Without a figure the picture keeps the cost of one sending.
  const ed = html.slice(html.indexOf('>Ed<'));
  assert.ok(text(ed).indexOf('On the air: 89 bytes, about 0.9 s each time it is sent on') >= 0, text(ed));
});

test('live: a new message starts with its first reception\'s count and grows with the next', async () => {
  const p = await livePage(loaded());
  await p.hear([wsPacket('ff01', 'Fay: on air', 'O2', 4, 147)]);
  let fay = p.state().find((m) => m.packetHash === 'ff01');
  assert.strictEqual(fay.relayCount, 4);
  assert.ok(metaOf(p.html(), 'Fay').indexOf('airtime at least 5.8 s') > 0, metaOf(p.html(), 'Fay'));
  const drawn = p.html();
  await p.hear([wsPacket('ff01', 'Fay: on air', 'O3', 9, 147), wsPacket('ff01', 'Fay: on air', 'O4', 12, 147)]);
  fay = p.state().find((m) => m.packetHash === 'ff01');
  assert.strictEqual(fay.relayCount, 12, 'the store\'s count after the last reception');
  assert.strictEqual(fay.repeats, 3);
  assert.strictEqual(p.html(), drawn, 'receptions of a message already shown do not redraw the list');
  await p.hear([wsPacket('ff01', 'Fay: on air', 'O5', 11, 147)]);
  assert.strictEqual(p.state().find((m) => m.packetHash === 'ff01').relayCount, 12, 'never lower');
});

test('live: a loaded message grows too; a reception without the fields takes the figure away', async () => {
  const p = await livePage(loaded());
  await p.hear([wsPacket('aa01', 'Ann: hello', 'O2', 140, 147)]);
  assert.strictEqual(p.state().find((m) => m.packetHash === 'aa01').relayCount, 140);
  await p.hear([wsPacket('aa01', 'Ann: hello', 'O3')]);
  const ann = p.state().find((m) => m.packetHash === 'aa01');
  assert.strictEqual(ann.relayCount, undefined, 'not a number that may be too low');
  // A new message without the fields has no figure.
  await p.hear([wsPacket('ff02', 'Gus: hi', 'O2')]);
  assert.ok(metaOf(p.html(), 'Gus').indexOf('airtime') < 0);
});

test('REST merge: a fresher live count is kept when an older response comes back', async () => {
  const p = await livePage(loaded());
  const merge = p.win._channelsMergeWsAppendedIntoRestForTest;
  const current = [{ packetHash: 'aa01', relayCount: 150, relayFrameBytes: 147, _fromWS: true }];
  const rest = [{ packetHash: 'aa01', relayCount: 129, relayFrameBytes: 147 }];
  const out = merge(current, rest);
  assert.strictEqual(out[0].relayCount, 150);
  assert.strictEqual(rest[0].relayCount, 129, 'the response itself is not changed');
  assert.strictEqual(merge([{ packetHash: 'aa01', relayCount: 100 }], rest)[0].relayCount, 129, 'a higher response count wins');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
