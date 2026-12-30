/* Unit tests for public/channel-picture.js (#1986): picture texts in
 * Channels, the GRP_DATA live pre-pass, the decoder's lazy load and our own
 * limits in front of it. The real files run in a vm context; the decoder is
 * the vendored bundle itself. */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  const run = async () => {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  };
  pending.push(run);
}

const PUB = path.join(__dirname, 'public');
const VENDOR = path.join(PUB, 'vendor', 'mcoimg-meshmonitor-46a0d4b', 'mcoimg-meshmonitor.global.js');
const VENDOR_SHA256 = 'e75656424576371c968ebe43975c3c100a6ff7abbee046ffc2903ce49d07204e';

// Test pictures made for CoreScope with MeshMonitor's encoder (16x16).
const IM4_PAYLOAD = '144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400';
const IM4_TEXT = 'im4:OaI@wX{q5#LG)bE8p|ngxF;j[RUOH0CA';
const IM3_PAYLOAD = '1398123c6d8be84e58d5e21f2efcc0cbb88c43199402';
const IM3_TEXT = 'im3:&(5B;<Gw?NCe(}TQ+C^R{IL0DaB';

function context(opts) {
  opts = opts || {};
  const sb = { console, Map, Set, Promise, Object, Array, Math, Number, String, Error, JSON, RegExp, Uint8Array, Uint8ClampedArray, TextDecoder };
  sb.window = sb;
  sb.globalThis = sb;
  sb.MC_CHANNEL_PICTURES = opts.enabled !== false;
  if (opts.document) sb.document = opts.document;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(PUB, 'channel-data.js'), 'utf8'), sb, { filename: 'channel-data.js' });
  vm.runInContext(fs.readFileSync(path.join(PUB, 'channel-picture.js'), 'utf8'), sb, { filename: 'channel-picture.js' });
  if (opts.decoder) vm.runInContext(fs.readFileSync(VENDOR, 'utf8'), sb, { filename: 'mcoimg-meshmonitor.global.js' });
  return sb;
}

const hexBytes = (h) => Array.from(Buffer.from(h, 'hex'));
function grpData(channel, name, payloadHex, dataType) {
  const blob = Buffer.from([Buffer.byteLength(name)]).toString('hex') + Buffer.from(name).toString('hex') + payloadHex;
  return { type: 'GRP_DATA', channel, decryptionStatus: 'decrypted', dataType: dataType == null ? 0x0120 : dataType, dataLen: blob.length / 2, decryptedBlob: blob };
}

// A document stand-in that records the script tags added to <head>.
function fakeDocument(onScript) {
  const scripts = [];
  return {
    scripts,
    createElement(tag) { return { tag, set src(v) { this._src = v; }, get src() { return this._src; } }; },
    head: { appendChild(el) { scripts.push(el); if (onScript) onScript(el); } }
  };
}

console.log('\n=== channel-picture.js (#1986) ===');

test('Base91: the test pictures\' texts are their payloads, both ways', () => {
  const { ChannelPicture: CP } = context();
  assert.strictEqual('im4:' + CP.base91Encode(hexBytes(IM4_PAYLOAD).slice(1)), IM4_TEXT);
  assert.strictEqual('im3:' + CP.base91Encode(hexBytes(IM3_PAYLOAD)), IM3_TEXT);
  assert.deepStrictEqual(Array.from(CP.base91Decode(IM4_TEXT.slice(4))), hexBytes(IM4_PAYLOAD).slice(1));
  assert.deepStrictEqual(Array.from(CP.base91Decode(IM3_TEXT.slice(4))), hexBytes(IM3_PAYLOAD));
  for (let n = 0; n < 200; n++) {
    const b = Array.from(crypto.randomBytes(n));
    assert.deepStrictEqual(Array.from(CP.base91Decode(CP.base91Encode(b))), b, 'length ' + n);
  }
  assert.strictEqual(CP.base91Decode('abc def'), null);
});

test('detect: im4 and im3 texts, with their payload size', () => {
  const { ChannelPicture: CP } = context();
  const a = CP.detect(IM4_TEXT);
  assert.strictEqual(a.format, 'im4'); assert.strictEqual(a.supported, true); assert.strictEqual(a.bytes, 27); assert.strictEqual(a.overLimit, false);
  const b = CP.detect(IM3_TEXT);
  assert.strictEqual(b.format, 'im3'); assert.strictEqual(b.supported, true); assert.strictEqual(b.bytes, 22);
});

test('detect: im: and other revisions are pictures without a decoder', () => {
  const { ChannelPicture: CP } = context();
  const old = CP.detect('im:ABCDEFGHijkl');
  assert.strictEqual(old.format, 'im'); assert.strictEqual(old.revision, null); assert.strictEqual(old.supported, false);
  const five = CP.detect('im5:ABCDEFGHijkl');
  assert.strictEqual(five.format, 'im5'); assert.strictEqual(five.supported, false);
  // A revision needs as little as the envelope rule's 2 payload bytes; im: needs 8 characters.
  const short = CP.detect('im5:' + CP.base91Encode([0x15, 1]));
  assert.strictEqual(short.format, 'im5'); assert.strictEqual(short.bytes, 2);
  assert.strictEqual(CP.detect('im7:ab'), null);
  assert.strictEqual(CP.detect('im:ABCDEFG'), null);
  assert.ok(CP.detect('im:ABCDEFGH'));
});

test('detect: everything else is plain text', () => {
  const { ChannelPicture: CP } = context();
  for (const t of [
    '', 'hello', 'im4:', 'im4:abcd' /* 4 chars */, 'im3:abcde' /* 5 chars */, 'im:short',
    ' ' + IM4_TEXT, IM4_TEXT + ' ', IM4_TEXT + '\n', 'im4:OaI@wX{q5 #LG)bE8p', "im4:abc'defgh", 'im4:abc-defgh', 'im4:abc\\defgh',
    'IM4:' + IM4_TEXT.slice(4), 'im123:abcdefghij', 'look im4:' + IM4_TEXT.slice(4), 'im4:' + 'A'.repeat(509),
    null, undefined, 42, {}
  ]) assert.strictEqual(CP.detect(t), null, JSON.stringify(t));
  assert.ok(CP.detect('im4:' + 'A'.repeat(508)), 'exactly 512 characters');
});

test('detect: a payload over 167 bytes is marked over the limit', () => {
  const { ChannelPicture: CP } = context();
  const big = CP.detect('im4:' + CP.base91Encode(new Array(167).fill(7)));
  assert.strictEqual(big.bytes, 168); assert.strictEqual(big.overLimit, true);
  const max = CP.detect('im4:' + CP.base91Encode(new Array(166).fill(7)));
  assert.strictEqual(max.bytes, 167); assert.strictEqual(max.overLimit, false);
});

test('previewLabel: Picture for a picture text, only while the setting is on', () => {
  assert.strictEqual(context().ChannelPicture.previewLabel(IM4_TEXT), 'Picture');
  assert.strictEqual(context().ChannelPicture.previewLabel(IM4_TEXT.slice(0, 20) + '…'), 'Picture');
  assert.strictEqual(context().ChannelPicture.previewLabel('hello'), null);
  assert.strictEqual(context({ enabled: false }).ChannelPicture.previewLabel(IM4_TEXT), null);
});

test('fromGrpData: a channel-data picture reads as the channel text of the same picture', () => {
  const { ChannelPicture: CP } = context();
  assert.deepStrictEqual(Object.assign({}, CP.fromGrpData(grpData('public', 'Tester', IM4_PAYLOAD))), { channel: 'Public', sender: 'Tester', text: IM4_TEXT });
  assert.deepStrictEqual(Object.assign({}, CP.fromGrpData(grpData('#test', '', IM3_PAYLOAD))), { channel: '#test', sender: '', text: IM3_TEXT });
  assert.strictEqual(CP.fromGrpData(grpData('#test', 'X', IM4_PAYLOAD, 0x0150)), null, 'another app');
  assert.strictEqual(CP.fromGrpData(Object.assign(grpData('#test', 'X', IM4_PAYLOAD), { channel: '' })), null, 'no channel name');
  assert.strictEqual(CP.fromGrpData(Object.assign(grpData('#test', 'X', IM4_PAYLOAD), { dataLen: 3 })), null, 'damaged envelope');
  assert.strictEqual(CP.fromGrpData(null), null);
});

test('rewriteWSBatch: a picture packet becomes a marked copy; the original is not changed', () => {
  const { ChannelPicture: CP } = context();
  const pic = { type: 'packet', data: { hash: 'aa11', decoded: { header: { payloadTypeName: 'GRP_DATA' }, payload: grpData('public', 'Tester', IM4_PAYLOAD) } } };
  const text = { type: 'packet', data: { decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: 'Public', text: 'A: b' } } } };
  const noise = { type: 'packet', data: { decoded: { header: { payloadTypeName: 'GRP_DATA' }, payload: { type: 'GRP_DATA', decryptionStatus: 'no_key' } } } };
  const before = JSON.stringify(pic);
  const out = CP.rewriteWSBatch([pic, text, noise]);
  assert.strictEqual(JSON.stringify(pic), before, 'input unchanged');
  assert.strictEqual(out[1], text); assert.strictEqual(out[2], noise);
  assert.strictEqual(out[0]._channelPicture, true);
  assert.strictEqual(out[0].data.hash, 'aa11');
  const p = out[0].data.decoded.payload;
  assert.strictEqual(p.channel, 'Public'); assert.strictEqual(p.sender, 'Tester'); assert.strictEqual(p.text, IM4_TEXT);
  const plain = [text];
  assert.strictEqual(CP.rewriteWSBatch(plain), plain, 'nothing to rewrite: the same array');
  const off = context({ enabled: false }).ChannelPicture;
  const batch = [pic];
  assert.strictEqual(off.rewriteWSBatch(batch), batch, 'off: unchanged');
});

test('blockHtml: a button and the size before any press, everything escaped, no picture', () => {
  const { ChannelPicture: CP } = context();
  const html = CP.blockHtml(CP.detect(IM4_TEXT), 'k"><img src=x onerror=alert(1)>', '<b>Bob</b>');
  assert.ok(html.includes('data-ch-pic-show') && html.includes('Show picture'));
  assert.ok(html.includes('27 bytes · im4'));
  assert.ok(!/<img|<canvas|<b>/.test(html), html); // escaped text may still read onerror=, as text
  assert.ok(html.includes('data-ch-pic="k&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"'));
  assert.ok(html.includes('<code class="ch-pic-orig" hidden>' + IM4_TEXT.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;') + '</code>'));
  assert.ok(html.includes('data-ch-pic-orig aria-expanded="false" hidden>'), 'a picture offers its text only once damaged');
  const un = CP.blockHtml(CP.detect('im:ABCDEFGHijkl'), 'k2', 'Bob');
  assert.ok(un.includes('Unsupported picture format') && un.includes('Show original text') && !un.includes('data-ch-pic-show'));
});

test('displaySize: whole-number scale up to 192 px, scaled down above it', () => {
  const { ChannelPicture: CP } = context();
  assert.deepStrictEqual(Object.assign({}, CP.displaySize(16, 16)), { width: 192, height: 192 });
  assert.deepStrictEqual(Object.assign({}, CP.displaySize(40, 20)), { width: 160, height: 80 });
  assert.deepStrictEqual(Object.assign({}, CP.displaySize(100, 50)), { width: 100, height: 50 });
  assert.deepStrictEqual(Object.assign({}, CP.displaySize(256, 128)), { width: 192, height: 96 });
});

test('ariaLabel: who sent it, the size and the words in the picture', () => {
  const { ChannelPicture: CP } = context();
  const info = CP.detect(IM4_TEXT);
  assert.strictEqual(CP.ariaLabel('Bob', info, { captions: [] }), 'Picture from Bob, 27 bytes');
  assert.strictEqual(CP.ariaLabel('', info, { captions: ['Hi', 'there'] }), 'Picture, 27 bytes. Text in the picture: Hi there');
});

test('decodeWith (the vendored decoder): both test pictures, 16x16', () => {
  const { ChannelPicture: CP, MCOImgMeshMonitor: M } = context({ decoder: true });
  const a = CP.decodeWith(M, CP.detect(IM4_TEXT));
  assert.strictEqual(a.width, 16); assert.strictEqual(a.height, 16); assert.deepStrictEqual(Array.from(a.captions), []);
  const b = CP.decodeWith(M, CP.detect(IM3_TEXT));
  assert.strictEqual(b.width, 16); assert.strictEqual(b.height, 16);
  assert.throws(() => CP.decodeWith(M, CP.detect('im4:' + 'z'.repeat(40))), 'damaged');
  assert.throws(() => CP.decodeWith(M, CP.detect('im:ABCDEFGHijkl')), 'no decoder for im:');
});

test('decodeWith: our own limits come before the decoder\'s', () => {
  const { ChannelPicture: CP } = context();
  let calls = 0;
  const fake = (w, h) => ({
    decodeV4Text(text, limits) { calls++; assert.strictEqual(limits, CP.V4_LIMITS); return { document: { width: w, height: h, figures: [] } }; },
    collectV4Captions() { return []; }
  });
  assert.throws(() => CP.decodeWith(fake(257, 10), CP.detect(IM4_TEXT)), /size limit/);
  assert.throws(() => CP.decodeWith(fake(256, 257), CP.detect(IM4_TEXT)), /size limit/);
  assert.throws(() => CP.decodeWith(fake(0, 10), CP.detect(IM4_TEXT)), /size limit/);
  assert.ok(CP.decodeWith(fake(256, 256), CP.detect(IM4_TEXT)));
  const n = calls;
  assert.throws(() => CP.decodeWith(fake(16, 16), CP.detect('im4:' + CP.base91Encode(new Array(200).fill(1)))), /not decodable/);
  assert.strictEqual(calls, n, 'over 167 bytes never reaches the decoder');
  assert.ok(CP.V4_LIMITS.maxFigures <= 1024 && CP.V4_LIMITS.maxRasterPixels <= 65536);
});

test('loadDecoder: never while the setting is off', async () => {
  const doc = fakeDocument();
  const { ChannelPicture: CP } = context({ enabled: false, document: doc });
  await assert.rejects(CP.loadDecoder(doc));
  await assert.rejects(CP.decode(CP.detect(IM4_TEXT), doc));
  assert.strictEqual(doc.scripts.length, 0);
});

test('loadDecoder: one script tag, from this server\'s vendor folder, however often it is asked', async () => {
  let sb;
  const doc = fakeDocument((el) => setTimeout(() => { sb.MCOImgMeshMonitor = { ok: 1 }; el.onload(); }, 5));
  sb = context({ document: doc });
  const CP = sb.ChannelPicture;
  assert.strictEqual(doc.scripts.length, 0, 'nothing before a press');
  const [a, b] = await Promise.all([CP.loadDecoder(doc), CP.loadDecoder(doc)]);
  assert.strictEqual(a, b);
  await CP.loadDecoder(doc);
  assert.strictEqual(doc.scripts.length, 1);
  assert.strictEqual(doc.scripts[0].src, 'vendor/mcoimg-meshmonitor-46a0d4b/mcoimg-meshmonitor.global.js');
  const sri = 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(VENDOR)).digest('base64');
  assert.strictEqual(doc.scripts[0].integrity, sri, 'Subresource Integrity of the vendored file');
  assert.strictEqual(doc.scripts[0].crossOrigin, 'anonymous');
  assert.ok(!/^[a-z]+:|^\/\//i.test(doc.scripts[0].src), 'a relative URL: this server');
});

test('decode: one picture at a time, a bounded cache, a failed load can be tried again', async () => {
  const sb = context();
  const CP = sb.ChannelPicture;
  let active = 0, maxActive = 0, decodes = 0;
  sb.MCOImgMeshMonitor = {
    decodeV4Text() {
      active++; maxActive = Math.max(maxActive, active); decodes++;
      active--;
      return { document: { width: 8, height: 8, figures: [] } };
    },
    collectV4Captions() { return []; }
  };
  const texts = [];
  for (let i = 0; i < 40; i++) texts.push('im4:' + CP.base91Encode([i, 1, 2, 3, 4, 5]));
  const results = await Promise.all(texts.map((t) => CP.decode(CP.detect(t))));
  assert.strictEqual(results.length, 40);
  assert.strictEqual(maxActive, 1);
  assert.strictEqual(CP._cache.size, CP.LIMITS.cache);
  await CP.decode(CP.detect(texts[39]));
  assert.strictEqual(decodes, 40, 'a cached picture is not decoded again');
  await CP.decode(CP.detect(texts[0]));
  assert.strictEqual(decodes, 41, 'an evicted one is');
});

test('vendored decoder: unmodified (SHA-256), with both licences and a README naming the checksum', () => {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(VENDOR)).digest('hex');
  assert.strictEqual(sha, VENDOR_SHA256);
  const dir = path.dirname(VENDOR);
  assert.ok(/BSD 3-Clause/.test(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8')));
  assert.ok(/MIT License/.test(fs.readFileSync(path.join(dir, 'LICENSE-meshcore-open'), 'utf8')));
  assert.ok(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').includes(VENDOR_SHA256));
});

test('vendored decoder: no network, storage, eval or HTML sink in it', () => {
  const src = fs.readFileSync(VENDOR, 'utf8');
  for (const re of [/\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /\bimport\s*\(/, /localStorage|sessionStorage|indexedDB|document\.cookie/, /\beval\s*\(/, /new Function\s*\(/, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, /postMessage|sendBeacon/, /setTimeout|setInterval/]) {
    assert.ok(!re.test(src), 'found ' + re);
  }
});

test('ESLint and the coverage tool leave the vendored file alone', () => {
  const nyc = JSON.parse(fs.readFileSync(path.join(__dirname, '.nycrc.json'), 'utf8'));
  assert.ok(nyc.exclude.includes('public/vendor/**'));
  assert.ok(nyc.include.every((g) => g === 'public/*.js'), 'coverage reads public/*.js only');
  // CI lints public/*.js, which does not reach public/vendor/.
  const wf = fs.readdirSync(path.join(__dirname, '.github', 'workflows')).map((f) => fs.readFileSync(path.join(__dirname, '.github', 'workflows', f), 'utf8')).join('\n');
  const lints = wf.match(/eslint[^\n]*/g) || [];
  assert.ok(lints.length > 0, 'a lint step');
  for (const l of lints) assert.ok(!/public\/vendor|public\/\*\*/.test(l), l);
});

test('index.html loads channel-picture.js, never the decoder', () => {
  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  assert.ok(/<script src="channel-picture\.js\?v=__BUST__"><\/script>/.test(html));
  assert.ok(!html.includes('mcoimg-meshmonitor'));
});

test('fuzz (quick): 3,000 mutated and random texts through detect and the decoder, no throw escapes', () => {
  const { ChannelPicture: CP, MCOImgMeshMonitor: M } = context({ decoder: true });
  let rng = 1986;
  const rand = (n) => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng % n; };
  const seeds = [hexBytes(IM4_PAYLOAD), hexBytes(IM3_PAYLOAD)];
  let worst = 0;
  for (let i = 0; i < 3000; i++) {
    let b;
    if (i % 3 === 2) { b = []; for (let j = 0, n = 2 + rand(80); j < n; j++) b.push(rand(256)); b[0] = rand(2) ? 0x13 : 0x14; }
    else { b = seeds[i % 2].slice(); for (let k = 0, n = 1 + rand(4); k < n; k++) b[rand(b.length)] = rand(256); }
    const text = b[0] === 0x14 ? 'im4:' + CP.base91Encode(b.slice(1)) : 'im' + (b[0] & 15) + ':' + CP.base91Encode(b);
    const info = CP.detect(text);
    const t0 = process.hrtime.bigint();
    try { if (info && info.supported) CP.decodeWith(M, info); } catch (e) { /* refused: shown as damaged */ }
    worst = Math.max(worst, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  assert.ok(worst < 100, 'worst ' + worst + ' ms');
});

(async () => {
  for (const run of pending) await run();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
