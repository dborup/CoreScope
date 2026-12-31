/* Unit tests for public/channel-data.js (#1986): what a GRP_DATA packet
 * holds, read from the fields decoded_json already carries (dataType,
 * dataLen, decryptedBlob). No picture is decoded here.
 *
 * The picture payloads below were made for these tests with MeshMonitor's
 * own encoder (a 16x16 drawing); the sender name is invented.
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

function load() {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/channel-data.js', 'utf8'), ctx);
  return ctx.window.ChannelData;
}
const CD = load();

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}

// MCOimg payloads (subtype/revision byte first).
const IM4 = '144c098f7721a2e7695b4477c2aa16ff70e1075ec6651ccaa01400';
const IM3 = '1398123c6d8be84e58d5e21f2efcc0cbb88c43199402';
const hexOf = (s) => Buffer.from(s, 'utf8').toString('hex');
function blob(name, payloadHex) {
  const n = Buffer.byteLength(name, 'utf8');
  return n.toString(16).padStart(2, '0') + hexOf(name) + payloadHex;
}
function grpData(dataType, blobHex, extra) {
  return Object.assign({
    type: 'GRP_DATA', channel: 'Public', channelHash: 17, channelHashHex: '11',
    decryptionStatus: 'decrypted', dataType: dataType,
    dataLen: blobHex.length / 2, decryptedBlob: blobHex,
  }, extra || {});
}

console.log('=== channel-data: names ===');

test('module is exported on window and as a CommonJS module', () => {
  assert.ok(CD, 'window.ChannelData missing');
  const mod = require('./public/channel-data.js');
  assert.strictEqual(typeof mod.label, 'function');
});

test('the GRP_DATA base label is "Channel Data", with the old words kept as filter aliases', () => {
  const PL = vm.runInNewContext(fs.readFileSync('public/payload-labels.js', 'utf8') + ';window.PayloadLabels', { window: {} });
  assert.strictEqual(PL.GRP_DATA.short, 'Channel Data');
  assert.strictEqual(PL.TYPE_ALIASES['channel data'], 'GRP_DATA');
  assert.strictEqual(PL.TYPE_ALIASES['group data'], 'GRP_DATA');
});

test('an im4 picture is named "Picture"', () => {
  assert.strictEqual(CD.label(grpData(0x0120, blob('Tester', IM4))), 'Picture');
});

test('an im3 picture is named "Picture"', () => {
  assert.strictEqual(CD.label(grpData(0x0120, blob('Tester', IM3))), 'Picture');
});

test('a picture with an empty sender name is still a picture', () => {
  assert.strictEqual(CD.label(grpData(0x0120, blob('', IM4))), 'Picture');
});

test('a revision without a decoder is still named "Picture", marked unsupported', () => {
  const p = CD.picture(grpData(0x0120, blob('Tester', '1501020304')));
  assert.ok(p);
  assert.strictEqual(p.revision, 5);
  assert.strictEqual(p.format, 'im5');
  assert.strictEqual(p.supported, false);
  assert.strictEqual(CD.label(grpData(0x0120, blob('Tester', '1501020304'))), 'Picture');
});

test('picture() gives the sender, revision, format and payload size', () => {
  const p = CD.picture(grpData(0x0120, blob('Tester ✓', IM4)));
  assert.strictEqual(p.sender, 'Tester ✓');
  assert.strictEqual(p.revision, 4);
  assert.strictEqual(p.format, 'im4');
  assert.strictEqual(p.supported, true);
  assert.strictEqual(p.payloadBytes, IM4.length / 2);
  assert.strictEqual(p.payloadHex, IM4);
});

test('another MCO Advanced subtype is the app, not a picture', () => {
  const d = grpData(0x0120, blob('Tester', '2401020304'));
  assert.strictEqual(CD.picture(d), null);
  assert.strictEqual(CD.label(d), 'MCO Advanced');
});

test('every app in the firmware table is named, ranges included', () => {
  const cases = [
    [0x0100, 'MeshCore Open'], [0x0110, 'Ripple'], [0x011F, 'Ripple'], [0x0120, 'MCO Advanced'],
    [0x0130, 'StreamSensor'], [0x013F, 'StreamSensor'], [0x0140, 'Nelos'], [0x0150, 'Road Events'],
    [0x0160, 'Knit'], [0x0170, 'MeshTrax'], [0x0180, 'meshseq'], [0x0190, 'Meshage'],
  ];
  for (const [dt, name] of cases) assert.strictEqual(CD.appName(dt), name, dt.toString(16));
});

test('no app name for a type outside the table (reserved, dev, unallocated): "Channel Data"', () => {
  for (const dt of [0x0000, 0x00FF, 0x0101, 0x0121, 0x0191, 0x1234, 0xFEFF, 0xFF00, 0xFFF0, 0xFFFF]) {
    assert.strictEqual(CD.appName(dt), null, dt.toString(16));
    assert.strictEqual(CD.label(grpData(dt, '0102')), 'Channel Data', dt.toString(16));
  }
});

test('a channel the server cannot read is "Channel Data"', () => {
  for (const status of ['no_key', 'decryption_failed', undefined]) {
    const d = { type: 'GRP_DATA', channelHash: 17, channelHashHex: '11', decryptionStatus: status };
    assert.strictEqual(CD.label(d), 'Channel Data');
    assert.strictEqual(CD.readable(d), false);
  }
});

test('a decrypted but malformed envelope is "Channel Data", never a picture or an app', () => {
  const tooShort = { type: 'GRP_DATA', decryptionStatus: 'decrypted', error: 'inner too short' };
  const overrun = grpData(0x0120, '', { dataLen: 40, error: 'inner data_len exceeds buffer' });
  const lenMismatch = grpData(0x0120, blob('Tester', IM4), { dataLen: 3 });
  const notHex = grpData(0x0120, 'zz' + blob('Tester', IM4).slice(2));
  const oddHex = grpData(0x0120, blob('Tester', IM4) + '0', { dataLen: 34 });
  const badType = grpData('288', blob('Tester', IM4));
  const outOfRange = grpData(0x10120, blob('Tester', IM4));
  for (const d of [tooShort, overrun, lenMismatch, notHex, oddHex, badType, outOfRange]) {
    assert.strictEqual(CD.picture(d), null, JSON.stringify(d));
    assert.strictEqual(CD.label(d), 'Channel Data', JSON.stringify(d));
  }
});

test('a broken MCO envelope is not a picture (the app name stays)', () => {
  const nameTooLong = grpData(0x0120, '40' + hexOf('Tester') + IM4);
  const nonMinimalVaruint = grpData(0x0120, '8600' + hexOf('Tester') + IM4);
  const varuintNeverEnds = grpData(0x0120, 'ffffffffff' + IM4);
  const badUtf8 = grpData(0x0120, '02c328' + IM4);
  const overlong = grpData(0x0120, '02c0af' + IM4);
  const surrogate = grpData(0x0120, '03eda080' + IM4);
  const noBody = grpData(0x0120, blob('Tester', '14'));
  const im4Short = grpData(0x0120, blob('Tester', '1401020304'.slice(0, 8)));
  const im3Short = grpData(0x0120, blob('Tester', '13010203'));
  const empty = grpData(0x0120, '');
  for (const d of [nameTooLong, nonMinimalVaruint, varuintNeverEnds, badUtf8, overlong, surrogate, noBody, im4Short, im3Short, empty]) {
    assert.strictEqual(CD.picture(d), null, d.decryptedBlob);
    assert.strictEqual(CD.label(d), 'MCO Advanced', d.decryptedBlob);
  }
});

test('overlong 3- and 4-byte UTF-8 in the name is not a picture (#1986 review F3)', () => {
  // E0 80 AF and F0 80 80 AF are "/" in more bytes than it needs.
  const overlong3 = grpData(0x0120, '03e080af' + IM4);
  const overlong4 = grpData(0x0120, '04f08080af' + IM4);
  for (const d of [overlong3, overlong4]) {
    assert.strictEqual(CD.picture(d), null, d.decryptedBlob);
    assert.strictEqual(CD.label(d), 'MCO Advanced', d.decryptedBlob);
  }
});

test('the shortest valid 3- and 4-byte UTF-8 names are still read', () => {
  assert.strictEqual(CD.picture(grpData(0x0120, '03e0a080' + IM4)).sender, '\u0800');
  assert.strictEqual(CD.picture(grpData(0x0120, '04f0908080' + IM4)).sender, '\u{10000}');
});

test('a blob over the largest group data the radio sends is not a picture', () => {
  const big = blob('Tester', '14' + '00'.repeat(170));
  assert.strictEqual(CD.picture(grpData(0x0120, big)), null);
});

test('a two-byte varuint name length is read', () => {
  const name = 'x'.repeat(130);
  const hex = '8201' + hexOf(name) + IM4;
  const p = CD.picture(grpData(0x0120, hex));
  assert.ok(p);
  assert.strictEqual(p.sender, name);
});

test('label() is null for every other payload type', () => {
  assert.strictEqual(CD.label({ type: 'CHAN', text: 'a: b' }), null);
  assert.strictEqual(CD.label({ type: 'ADVERT' }), null);
  assert.strictEqual(CD.label(null), null);
  assert.strictEqual(CD.label(undefined), null);
});

test('typeLabel(payload_type, decoded) names GRP_DATA by its content, others by the base label', () => {
  assert.strictEqual(CD.typeLabel(6, grpData(0x0120, blob('Tester', IM4))), 'Picture');
  assert.strictEqual(CD.typeLabel(6, grpData(0x0150, '0102')), 'Road Events');
  assert.strictEqual(CD.typeLabel(6, null), 'Channel Data');
  assert.strictEqual(CD.typeLabel(5, { type: 'CHAN' }), null);
});

test('decoded_json given as a string is parsed', () => {
  assert.strictEqual(CD.label(JSON.stringify(grpData(0x0120, blob('Tester', IM4)))), 'Picture');
  assert.strictEqual(CD.label('{not json'), null);
});

test('perf: naming 30,000 maximum-size picture rows stays within budget, a re-render reads the memo', () => {
  // Measured on the dev box: first pass ~39 ms, re-render ~4 ms (#1986).
  // Budgets are 10x that, for slow CI runners.
  const big = blob('Tester', '14' + 'ab'.repeat(160));
  const rows = Array.from({ length: 30000 }, () => grpData(0x0120, big));
  let t = process.hrtime.bigint();
  for (const r of rows) CD.typeLabel(6, r);
  const first = Number(process.hrtime.bigint() - t) / 1e6;
  t = process.hrtime.bigint();
  for (const r of rows) CD.typeLabel(6, r);
  const again = Number(process.hrtime.bigint() - t) / 1e6;
  console.log('    30k rows: first ' + first.toFixed(1) + ' ms, re-render ' + again.toFixed(1) + ' ms');
  assert.ok(first < 400, 'first pass ' + first + ' ms');
  assert.ok(again < 60, 're-render ' + again + ' ms');
});

test('the memo does not leak a caller\'s change into another result', () => {
  const d = grpData(0x0120, blob('Tester', IM4));
  const p = CD.picture(d);
  p.sender = 'changed';
  assert.strictEqual(CD.picture(d).sender, 'Tester');
  const e = CD.envelope(d);
  e.blob[0] = 99;
  assert.strictEqual(CD.envelope(d).blob[0], 6);
});

console.log('=== packet filter: data field ===');

function loadFilter(withChannelData) {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/payload-labels.js', 'utf8'), ctx);
  if (withChannelData) vm.runInContext(fs.readFileSync('public/channel-data.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/link-margin.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync('public/packet-filter.js', 'utf8'), ctx);
  return ctx.window.PacketFilter;
}
const PF = loadFilter(true);
const row = (pt, decoded) => ({ payload_type: pt, decoded_json: JSON.stringify(decoded) });
const picRow = row(6, grpData(0x0120, blob('Tester', IM4)));
const appRow = row(6, grpData(0x0150, '0102'));
const lockedRow = row(6, { type: 'GRP_DATA', channelHash: 17, decryptionStatus: 'no_key' });
const textRow = row(5, { type: 'CHAN', channel: 'Public', text: 'Tester: im4:abc', sender: 'Tester' });
const match = (expr, p) => { const c = PF.compile(expr); if (c.error) throw new Error(c.error); return c.filter(p); };

test('data == Picture keeps only picture packets', () => {
  assert.strictEqual(match('data == Picture', picRow), true);
  assert.strictEqual(match('data == picture', picRow), true);
  assert.strictEqual(match('data == Picture', appRow), false);
  assert.strictEqual(match('data == Picture', lockedRow), false);
  assert.strictEqual(match('data == Picture', textRow), false);
});

test('data names the app and "Channel Data"', () => {
  assert.strictEqual(match('data == "Road Events"', appRow), true);
  assert.strictEqual(match('data == "Channel Data"', lockedRow), true);
  assert.strictEqual(match('data contains "road"', appRow), true);
});

test('type == "Channel Data" and the old "Group Data" both select every GRP_DATA packet', () => {
  for (const r of [picRow, appRow, lockedRow]) {
    assert.strictEqual(match('type == "Channel Data"', r), true);
    assert.strictEqual(match('type == "Group Data"', r), true);
    assert.strictEqual(match('type == GRP_DATA', r), true);
  }
  assert.strictEqual(match('type == "Channel Data"', textRow), false);
});

test('data is listed among the fields, and its values are suggested after "data =="', () => {
  assert.ok(PF.FIELDS.some(f => f.name === 'data'));
  const s = PF.suggest('data == ', 8).suggestions.map(x => x.value);
  assert.ok(s.indexOf('Picture') !== -1, s.join());
  assert.ok(s.indexOf('"Channel Data"') !== -1, s.join());
  assert.ok(s.indexOf('"MCO Advanced"') !== -1, s.join());
});

test('data != Picture matches no packet that is not channel data, as payload.* fields (#1986 review F4)', () => {
  assert.strictEqual(match('data != Picture', textRow), false);
  assert.strictEqual(match('data != Picture', row(4, { type: 'ADVERT', name: 'N' })), false);
  assert.strictEqual(match('data != Picture', { payload_type: 6, decoded_json: null }), true); // channel data, contents unknown
  assert.strictEqual(match('data != Picture', appRow), true);
  assert.strictEqual(match('data != Picture', lockedRow), true);
  assert.strictEqual(match('data != Picture', picRow), false);
});

test('the data field help says other packets match nothing', () => {
  assert.ok(/no value|none matches/.test(PF.FIELDS.find(f => f.name === 'data').desc));
});

test('the data filter parses a row once and keeps it on the row (#1986 review F2)', () => {
  const r = row(6, grpData(0x0120, blob('Tester', IM4)));
  assert.strictEqual(r._parsedDecoded, undefined);
  assert.strictEqual(match('data == Picture', r), true);
  const parsed = r._parsedDecoded;
  assert.ok(parsed && parsed.type === 'GRP_DATA');
  r.decoded_json = 'not json'; // a second pass must read the kept object, not the string
  assert.strictEqual(match('data == Picture', r), true);
  assert.strictEqual(r._parsedDecoded, parsed);
  // a row the Packets page already parsed is used as is
  const pre = { payload_type: 6, decoded_json: '{}', _parsedDecoded: grpData(0x0150, '0102') };
  assert.strictEqual(match('data == "Road Events"', pre), true);
});

test('data filter over 30,000 rows is fast on a second pass', () => {
  const rows = [];
  for (let i = 0; i < 30000; i++) rows.push(i % 3 ? row(6, grpData(0x0120, blob('Tester', IM4))) : Object.assign({}, textRow));
  const c = PF.compile('data == Picture');
  const t0 = Date.now(); rows.forEach(r => c.filter(r));
  const t1 = Date.now(); let n = 0; rows.forEach(r => { if (c.filter(r)) n++; });
  const second = Date.now() - t1;
  assert.strictEqual(n, 20000);
  assert.ok(second < 150, 'second pass ' + second + ' ms (first ' + (t1 - t0) + ' ms)');
});

test('without channel-data.js loaded the data field is empty, not an error', () => {
  const bare = loadFilter(false);
  const c = bare.compile('data == Picture');
  assert.strictEqual(c.error, null);
  assert.strictEqual(c.filter(picRow), false);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
