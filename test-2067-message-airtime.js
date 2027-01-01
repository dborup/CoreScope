/* #2067: what each channel message cost on the air, at least. Runs the real
 * public/message-airtime.js, channel-data.js, channel-picture.js and
 * channels.js in vm contexts.
 *
 *   - the figure: (relayHashCount + 1, the sender) × the time on air of
 *     minFrameBytes from /api/config/client frameAirtimeMs, each sending at
 *     the lower edge of its whole-millisecond entry, rounded down: always
 *     "at least";
 *   - the meta line: "airtime at least 189 s" (one decimal under 10 s), also
 *     with no repeater seen; nothing without the fields;
 *   - under a picture: "Airtime: at least 200 s in all, sent on by at least
 *     136 repeaters · What does it cost?" ("Airtime: at least 0.9 s, no
 *     repeater seen sending it on" without one), the frame's bytes on the
 *     size line;
 *   - one explanation for both, with a link to Tools › What does a message
 *     cost?;
 *   - live: through the socket handler init() registers (debouncedOnWS,
 *     called without the debounce), as the page's WebSocket delivers them: a
 *     new message starts with its first reception's count, a later reception
 *     sets it to the store's figure, lower too (#2092: the store corrects a
 *     figure; "at least" never keeps one that is too high), a reception without
 *     the fields takes the figure away until the next load; receptions of a
 *     message already shown do not redraw the list;
 *   - a fetch: through the page's own refresh and channel load, with the
 *     server's answer played by the test: the response's figure and frame,
 *     the server's one consistent answer, whatever the page had (#2092
 *     review F1); a live reception sets it after that.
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
  // The answer to /channels/{hash}/messages: a test sets it (a value, or a
  // function returning a value or a promise) to play the server.
  let messagesAnswer = { messages: [] };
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
    api: (p) => {
      if (p.indexOf('/observers') === 0) return Promise.resolve({ observers: [] });
      if (/^\/channels\/[^?]+\/messages/.test(p)) return Promise.resolve(typeof messagesAnswer === 'function' ? messagesAnswer(p) : messagesAnswer);
      return Promise.resolve({ channels: [], messages: [] });
    },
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
    answer: (a) => { messagesAnswer = a; },
    // The page's own refresh, as a region switch runs it (no cache).
    fetch: async (msgs) => {
      messagesAnswer = { messages: msgs };
      await win._channelsRefreshMessagesForTest({ regionSwitch: true, forceNoCache: true });
      await settle();
    },
  };
}

// A reception of a #dk text as the server broadcasts it (store.go): hop
// hash count and frame on both levels, as setLiveRelayFields puts them.
function wsPacket(hash, body, observer, relays, frame) {
  const pkt = { observer_name: observer, raw_hex: '1502aabb' + 'cd'.repeat(80) };
  const data = { id: 7, hash, observer_id: observer, observer_name: observer, raw_hex: pkt.raw_hex, packet: pkt,
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { type: 'CHAN', channel: '#dk', text: body, path_len: 2 } } };
  if (relays !== undefined) {
    data.relay_hash_count = pkt.relay_hash_count = relays;
    data.min_frame_bytes = pkt.min_frame_bytes = frame;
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

test('figure: the sender and each repeater once, each sending at the lower edge of its table entry', () => {
  const MA = airtimeContext();
  const f = MA.figure({ relayHashCount: 136, minFrameBytes: 147 });
  assert.strictEqual(f.relays, 136);
  assert.strictEqual(f.perSendMs, 1470);
  assert.strictEqual(f.totalMs, 137 * 1469.5);
  assert.strictEqual(MA.figure({ relayHashCount: 0, minFrameBytes: 147 }).totalMs, 1469.5, 'a message that was heard was sent once');
});

test('figure: none without both fields, with a bad value, or without the table', () => {
  const MA = airtimeContext();
  for (const m of [null, {}, { relayHashCount: 3 }, { minFrameBytes: 100 }, { relayHashCount: -1, minFrameBytes: 100 },
    { relayHashCount: 1.5, minFrameBytes: 100 }, { relayHashCount: '3', minFrameBytes: 100 }, { relayHashCount: 3, minFrameBytes: 0 },
    { relayHashCount: 3, minFrameBytes: 256 }, { relayCount: 3, relayFrameBytes: 100 }]) {
    assert.strictEqual(MA.figure(m), null, JSON.stringify(m));
  }
  assert.strictEqual(airtimeContext(null).figure({ relayHashCount: 3, minFrameBytes: 100 }), null);
  assert.strictEqual(airtimeContext([0, 'x']).figure({ relayHashCount: 3, minFrameBytes: 1 }), null);
});

test('secondsAtLeast: rounded down, one decimal under 10 s', () => {
  const MA = airtimeContext();
  assert.strictEqual(MA.secondsAtLeast(189999), '189 s');
  assert.strictEqual(MA.secondsAtLeast(10000), '10 s');
  assert.strictEqual(MA.secondsAtLeast(9999), '9.9 s');
  assert.strictEqual(MA.secondsAtLeast(1469.5), '1.4 s');
  assert.strictEqual(MA.secondsAtLeast(0), '0.0 s');
});

test('metaText: "airtime at least 189 s", also with no repeater seen', () => {
  const MA = airtimeContext();
  assert.strictEqual(MA.metaText(MA.figure({ relayHashCount: 128, minFrameBytes: 147 })), 'airtime at least 189 s');
  assert.strictEqual(MA.metaText(MA.figure({ relayHashCount: 3, minFrameBytes: 147 })), 'airtime at least 5.8 s');
  assert.strictEqual(MA.metaText(MA.figure({ relayHashCount: 0, minFrameBytes: 147 })), 'airtime at least 1.4 s');
});

test('pictureText: the issue\'s line, "at least" on both numbers; none seen says so', () => {
  const MA = airtimeContext();
  assert.strictEqual(MA.pictureText(MA.figure({ relayHashCount: 136, minFrameBytes: 147 })),
    'Airtime: at least 201 s in all, sent on by at least 136 repeaters');
  assert.strictEqual(MA.pictureText(MA.figure({ relayHashCount: 1, minFrameBytes: 148 })),
    'Airtime: at least 2.9 s in all, sent on by at least 1 repeater');
  assert.strictEqual(MA.pictureText(MA.figure({ relayHashCount: 0, minFrameBytes: 148 })), 'Airtime: at least 1.4 s, no repeater seen sending it on');
});

test('buttons: real buttons that say what they open', () => {
  const MA = airtimeContext();
  const fig = MA.figure({ relayHashCount: 128, minFrameBytes: 147 });
  const meta = MA.metaHtml(fig);
  assert.match(meta, /^<button type="button" class="ch-airtime-btn" data-airtime-explain aria-expanded="false" aria-controls="chAirtimeExplain">airtime at least 189 s<\/button>$/);
  assert.match(MA.pictureHtml(fig), /sent on by at least 128 repeaters · <button type="button" class="ch-airtime-btn"[^>]*>What does it cost\?<\/button><\/div>$/);
});

test('explanation: short, at least, the sender and the repeaters, a link to the cost page', () => {
  const MA = airtimeContext();
  const t = MA.explanationHtml(MA.figure({ relayHashCount: 128, minFrameBytes: 147 }));
  assert.ok(t.indexOf('<a href="#/tools/message-cost">What does a message cost?</a>') >= 0);
  assert.strictEqual(text(t), 'At least 189 s in all. The sender and at least 128 repeaters sent this message, about 1.5 s each. ' +
    'Repeaters that no observer heard are not counted, so the real figure is the same or higher. ' +
    'The seconds are added up: the mesh is not busy that long in any one place. What does a message cost?');
  assert.ok(!/<script|style=|color/i.test(t), 'neutral: no colours');
  assert.strictEqual(text(MA.explanationHtml(MA.figure({ relayHashCount: 0, minFrameBytes: 147 }))),
    'At least 1.4 s in all. The sender sent this message, about 1.5 s; no observer saw a repeater send it on. ' +
    'Repeaters that no observer heard are not counted, so the real figure is the same or higher. What does a message cost?');
  assert.ok(/at least 1 repeater sent/.test(text(MA.explanationHtml(MA.figure({ relayHashCount: 1, minFrameBytes: 147 })))));
});

test('liveFields: from either level; none unless both are counts', () => {
  const MA = airtimeContext();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(MA.liveFields({ relay_hash_count: 4, min_frame_bytes: 99 }))), { relayHashCount: 4, minFrameBytes: 99 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(MA.liveFields({ packet: { relay_hash_count: 0, min_frame_bytes: 99 } }))), { relayHashCount: 0, minFrameBytes: 99 });
  assert.strictEqual(MA.liveFields({ relay_hash_count: 4 }), null);
  assert.strictEqual(MA.liveFields({ relay_count: 4, relay_frame_bytes: 99 }), null);
  assert.strictEqual(MA.liveFields({}), null);
  assert.strictEqual(MA.liveFields(null), null);
});

test('grow: the store\'s figure after the reception, lower too (#2092); without the fields, no figure', () => {
  const MA = airtimeContext();
  const m = { relayHashCount: 10, minFrameBytes: 100 };
  assert.strictEqual(MA.grow(m, { relayHashCount: 10, minFrameBytes: 100 }), false);
  assert.strictEqual(m.relayHashCount, 10, 'the same count again is the same count, not twice');
  assert.strictEqual(MA.grow(m, { relayHashCount: 14, minFrameBytes: 100 }), true);
  assert.strictEqual(m.relayHashCount, 14);
  // An older, higher figure the store has corrected: the page follows it.
  assert.strictEqual(MA.grow(m, { relayHashCount: 7, minFrameBytes: 100 }), true);
  assert.strictEqual(m.relayHashCount, 7);
  assert.strictEqual(MA.grow(m, { relayHashCount: 7, minFrameBytes: 96 }), true);
  assert.strictEqual(m.minFrameBytes, 96, 'a lower frame too');
  assert.strictEqual(MA.grow(m, { relayHashCount: 14, minFrameBytes: 100 }), true);
  assert.strictEqual(MA.grow(m, null), true);
  assert.strictEqual(MA.figure(m), null);
  assert.strictEqual(MA.grow(m, null), false);
  const fresh = {};
  assert.strictEqual(MA.grow(fresh, { relayHashCount: 2, minFrameBytes: 80 }), true);
  assert.strictEqual(fresh.minFrameBytes, 80);
});

// ---- the page -----------------------------------------------------------

const loaded = () => [
  { sender: 'Ann', text: 'hello', packetHash: 'aa01', repeats: 3, observers: ['O1'], hops: 2, timestamp: '2026-12-31T12:00:00Z', relayHashCount: 128, minFrameBytes: 147 },
  { sender: 'Bo', text: 'quiet', packetHash: 'aa02', repeats: 1, observers: ['O1'], hops: 0, timestamp: '2026-12-31T12:01:00Z', relayHashCount: 0, minFrameBytes: 60 },
  { sender: 'Cy', text: 'old', packetHash: 'aa03', repeats: 1, observers: ['O1'], hops: 1, timestamp: '2026-12-31T12:02:00Z' },
  { sender: 'Di', text: PIC, packetHash: 'aa04', repeats: 2, observers: ['O1'], hops: 1, timestamp: '2026-12-31T12:03:00Z', airBytes: 89, relayHashCount: 136, minFrameBytes: 147 },
  { sender: 'Ed', text: PIC, packetHash: 'aa05', repeats: 1, observers: ['O1'], hops: 1, timestamp: '2026-12-31T12:04:00Z', airBytes: 89 },
];

test('meta line: the figure after the hops; none without it; a picture has it under the picture', async () => {
  const p = await livePage(loaded());
  const html = p.html();
  assert.ok(/3× heard · 2 hops · airtime at least 189 s · /.test(metaOf(html, 'Ann')), metaOf(html, 'Ann'));
  assert.ok(metaOf(html, 'Bo').indexOf('airtime at least 0.5 s') > 0, metaOf(html, 'Bo'));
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
  assert.strictEqual(fay.relayHashCount, 4);
  assert.ok(metaOf(p.html(), 'Fay').indexOf('airtime at least 7.3 s') > 0, metaOf(p.html(), 'Fay'));
  const drawn = p.html();
  await p.hear([wsPacket('ff01', 'Fay: on air', 'O3', 9, 147), wsPacket('ff01', 'Fay: on air', 'O4', 12, 147)]);
  fay = p.state().find((m) => m.packetHash === 'ff01');
  assert.strictEqual(fay.relayHashCount, 12, 'the store\'s count after the last reception');
  assert.strictEqual(fay.repeats, 3);
  assert.strictEqual(p.html(), drawn, 'receptions of a message already shown do not redraw the list');
  // #2092: a figure the store corrected down is shown as it is now.
  await p.hear([wsPacket('ff01', 'Fay: on air', 'O5', 11, 147)]);
  assert.strictEqual(p.state().find((m) => m.packetHash === 'ff01').relayHashCount, 11, 'the store\'s figure, lower too');
});

test('live: a loaded message grows too; a reception without the fields takes the figure away', async () => {
  const p = await livePage(loaded());
  await p.hear([wsPacket('aa01', 'Ann: hello', 'O2', 140, 147)]);
  assert.strictEqual(p.state().find((m) => m.packetHash === 'aa01').relayHashCount, 140);
  await p.hear([wsPacket('aa01', 'Ann: hello', 'O3')]);
  const ann = p.state().find((m) => m.packetHash === 'aa01');
  assert.strictEqual(ann.relayHashCount, undefined, 'not a number that may be too low');
  // A new message without the fields has no figure.
  await p.hear([wsPacket('ff02', 'Gus: hi', 'O2')]);
  assert.ok(metaOf(p.html(), 'Gus').indexOf('airtime') < 0);
});

// A row of /api/channels/{hash}/messages for Ann's message, with or without
// the figure.
function annRow(relays, frame) {
  const row = Object.assign({}, loaded()[0]);
  delete row.relayHashCount; delete row.minFrameBytes;
  if (relays !== undefined) { row.relayHashCount = relays; row.minFrameBytes = frame; }
  return row;
}
const annFigure = (p) => {
  const m = p.state().find((x) => x.packetHash === 'aa01');
  return [m.relayHashCount, m.minFrameBytes];
};

test('fetch: takes the response\'s figure and frame, the server\'s one answer; a live reception sets it after (#2092 review F1)', async () => {
  // A flood-only message throughout: the page was loaded with 2, then its
  // copies were missed (phone asleep, socket down).
  const start = loaded();
  start[0].relayHashCount = 2;
  const p = await livePage(start);
  const rows = (relays, frame) => [annRow(relays, frame)].concat(loaded().slice(1));
  await p.fetch(rows(6, 147));
  assert.deepStrictEqual(annFigure(p), [6, 147], 'a fetch after missed copies gives the server\'s 6');
  assert.ok(metaOf(p.html(), 'Ann').indexOf('airtime at least 10 s') > 0, metaOf(p.html(), 'Ann'));
  await p.fetch(rows(6, 147));
  assert.deepStrictEqual(annFigure(p), [6, 147], 'a second fetch: still 6');
  await p.hear([wsPacket('aa01', 'Ann: hello', 'O2', 7, 147)]);
  assert.deepStrictEqual(annFigure(p), [7, 147], 'a live reception: 7');
  await p.fetch(rows(5, 147));
  assert.deepStrictEqual(annFigure(p), [5, 147], 'a fetch read before that reception: its 5, for now');
  await p.fetch(rows(7, 147));
  assert.deepStrictEqual(annFigure(p), [7, 147], 'the next fetch: 7, never stuck low');
  // The frame comes from the response too, lower or higher, also when only
  // the frame changes.
  await p.fetch(rows(7, 143));
  assert.deepStrictEqual(annFigure(p), [7, 143], 'a lower frame');
  await p.fetch(rows(7, 151));
  assert.deepStrictEqual(annFigure(p), [7, 151], 'a higher frame');
  // A response without a figure has none, whatever the page had.
  await p.fetch(rows());
  assert.deepStrictEqual(annFigure(p), [undefined, undefined], 'no figure in the response: none on the page');
  assert.ok(metaOf(p.html(), 'Ann').indexOf('airtime') < 0, metaOf(p.html(), 'Ann'));
  // The merge does not change the response.
  const merge = p.win._channelsMergeWsAppendedIntoRestForTest;
  const rest = [annRow(9, 147)];
  const out = merge([{ packetHash: 'aa01', relayHashCount: 150, minFrameBytes: 151, _fromWS: true }], rest);
  assert.deepStrictEqual([out[0].relayHashCount, out[0].minFrameBytes], [9, 147]);
  assert.deepStrictEqual([rest[0].relayHashCount, rest[0].minFrameBytes], [9, 147], 'the response itself is not changed');
});

test('fetch: a message heard live while the channel loads takes the response\'s figure; one the response lacks keeps its own (#2092 review F1)', async () => {
  const halRow = (relays) => ({ sender: 'Hal', text: 'mid-load', packetHash: 'ac01', repeats: 1, observers: ['O1'], hops: 1,
    timestamp: '2026-12-31T12:05:00Z', relayHashCount: relays, minFrameBytes: 147 });
  for (const [label, restRows, want] of [
    ['the response has it, higher', [halRow(9)], 9],
    ['the response has it, lower', [halRow(3)], 3],
    ['the response was read before it', [], 4],
  ]) {
    const p = await livePage([]);
    let resolve = null;
    p.answer(() => new Promise((r) => { resolve = r; }));
    const loading = p.win._channelsSelectChannelForTest('#dk');
    for (let i = 0; i < 5 && !resolve; i++) await new Promise((r) => setImmediate(r));
    assert.ok(resolve, label + ': the channel is loading');
    await p.hear([wsPacket('ac01', 'Hal: mid-load', 'O2', 4, 147)]);
    assert.strictEqual(p.state().find((m) => m.packetHash === 'ac01').relayHashCount, 4, label + ': appended live while loading');
    resolve({ messages: loaded().concat(restRows) });
    await loading;
    const hal = p.state().filter((m) => m.packetHash === 'ac01');
    assert.strictEqual(hal.length, 1, label + ': once');
    assert.strictEqual(hal[0].relayHashCount, want, label);
  }
});

test('revealDelta: how far the list scrolls to show the whole explanation (PR 2068 F2)', () => {
  const MA = airtimeContext();
  const view = { top: 100, bottom: 400 };
  assert.strictEqual(MA.revealDelta(view, { top: 150, bottom: 295 }), 0, 'in view: no scroll');
  assert.strictEqual(MA.revealDelta(view, { top: 100, bottom: 400 }), 0, 'exactly the view: no scroll');
  assert.strictEqual(MA.revealDelta(view, { top: 392, bottom: 537 }), 137, 'below: only as far as its bottom edge needs');
  assert.strictEqual(MA.revealDelta(view, { top: 60, bottom: 205 }), -40, 'above: only as far as its top edge needs');
  assert.strictEqual(MA.revealDelta(view, { top: 250, bottom: 650 }), 150, 'taller than the view: its top is shown');
});

test('a message the reader decrypted with their own key shows no figure, live (PR 2068 F4)', async () => {
  const p = await livePage(loaded());
  const own = wsPacket('bb01', 'Zed: own key', 'O1', 3, 93);
  own.data.decoded.payload.decryptedLocally = true;
  await p.hear([own, wsPacket('bb02', 'Yan: server read', 'O1', 3, 93)]);
  assert.ok(metaOf(p.html(), 'Zed').indexOf('airtime') < 0, 'no figure on the own-key message');
  assert.ok(metaOf(p.html(), 'Yan').indexOf('airtime at least') >= 0, 'the server-read one has it');
  const copy = wsPacket('bb01', 'Zed: own key', 'O2', 9, 93);
  copy.data.decoded.payload.decryptedLocally = true;
  await p.hear([copy]);
  const zed = p.state().find((m) => m.packetHash === 'bb01');
  assert.strictEqual(zed.relayHashCount, undefined, 'a later copy brings none either');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
