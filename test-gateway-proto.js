/* test-gateway-proto.js — unit tests for tools/gateway-proto (listen step):
 * KISS framing, MeshCore packet and advert parsing, the serial wrapper and
 * the listener's bookkeeping. The adverts are real packets heard on the mesh;
 * the expected values are what the server's decoder reports for them.
 */
'use strict';
const EventEmitter = require('events');
const kiss = require('./tools/gateway-proto/kiss');
const packet = require('./tools/gateway-proto/packet');
const serial = require('./tools/gateway-proto/serial');
const listen = require('./tools/gateway-proto/listen');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}
function hex(s) { return Buffer.from(s, 'hex'); }

// --- Real adverts (raw_hex from /api/packets?type=4) ---
const ADVERTS = [
  { label: 'direct, zero hop',
    raw: '1200fc7932c3602515d4392cf9ee3be65c5263fdf0a94d92dd1bc991108831270cbd027e126b61ffe01079e70211698f034b2e79a78ff1d8f64c7dfc6ddbc453db406a159c2417225e60b580f3d5c2d5ab8b51ec38af8121decf5c2bedd99b00c2f2d13aa20b92afa54803a76fa100444b5f353730305f5376656e64626f72675f4e',
    routeName: 'DIRECT', transportCodes: null, hashSize: 1, path: [],
    pubKey: 'fc7932c3602515d4392cf9ee3be65c5263fdf0a94d92dd1bc991108831270cbd',
    timestamp: 1796374018, name: 'DK_5700_Svendborg_N', lat: 55.092655, lon: 10.579879 },
  { label: 'transport flood, one 2-byte hop',
    raw: '103bca0000419f0e86606681044ea48f678a62b77860c002d2e4ae7f55637c4b25609db190e622d61a7e126bb504f63297baa4230cfda7867c9ccf68a91319120b281187813675944aabd27caabee5f120512c3cb56af6cfaa6c22ec87f8e11cbc5b34074d2fe0528bedee00925a24560304019600444b5f383636305f456a6572204261766e6568c3b86a',
    routeName: 'TRANSPORT_FLOOD', transportCodes: [0xca3b, 0x0000], hashSize: 2, path: ['9f0e'],
    pubKey: '86606681044ea48f678a62b77860c002d2e4ae7f55637c4b25609db190e622d6',
    timestamp: 1796374042, name: 'DK_8660_Ejer Bavnehøj', lat: 55.97705, lon: 9.83066 },
  { label: 'flood, eight 3-byte hops',
    raw: '11882814545b85dfc315c29a2d37021dfd62528ef391ace5c0e0808845b716e4999e300a96b7751c4a1cc9369c734eeaecfed3a0c1013c1c11d2658f156b06f08397ad9c50cfed52098eb9a0b3881093ef4124d55e0648f87dbbebdb8c73496a79f7e16a2efbbb6d5d71c11f59d9828552b2f86e5c69949082a59fcb36029244387003c2f1b6005345313438302d4a484243425265703032',
    routeName: 'FLOOD', transportCodes: null, hashSize: 3,
    path: ['281454', '5b85df', 'c315c2', '9a2d37', '021dfd', '62528e', 'f391ac', 'e5c0e0'],
    pubKey: '808845b716e4999e300a96b7751c4a1cc9369c734eeaecfed3a0c1013c1c11d2',
    timestamp: 1796575077, name: 'SE1480-JHBCBRep02', lat: 57.686084, lon: 11.989442 },
  { label: 'flood, one 1-byte hop',
    raw: '11011abc88cc1c601f18572ecf562d11a6171520dfe0365e64879a2ed03890059b8dd0e48d156bcde7059af4089e77f7015a371adc0426bcaa58d164c56ce05da8b7bd493ecc57979b8c32fbd094dbd964b477fdc9e9830720b7b489a6c6c341cdb5d2c8c1dc01926898510324f8bf00444b5f313130305fc398737465676164655f5265706561',
    routeName: 'FLOOD', transportCodes: null, hashSize: 1, path: ['1a'],
    pubKey: 'bc88cc1c601f18572ecf562d11a6171520dfe0365e64879a2ed03890059b8dd0',
    timestamp: 1796574692, name: 'DK_1100_Østegade_Repea', lat: 55.67908, lon: 12.5809 },
];

console.log('KISS framing');
{
  eq(kiss.encodeFrame(0x00, hex('0102')).toString('hex'), 'c0000102c0', 'a plain data frame is FEND type data FEND');
  eq(kiss.encodeFrame(0x00, hex('c0db')).toString('hex'), 'c000dbdcdbddc0', 'FEND and FESC in the data are escaped');
  eq(kiss.encodeHardware(kiss.HW.GET_RADIO).toString('hex'), 'c0060bc0', 'a SetHardware request is type 0x06 plus the sub-command');
  let threw = false;
  try { kiss.encodeFrame(0x00, Buffer.alloc(kiss.MAX_FRAME)); } catch (e) { threw = true; }
  assert(threw, 'a frame over 512 bytes is refused');

  const d = new kiss.Decoder();
  eq(d.push(hex('ffffc0000102c0')).map(function (f) { return [f.type, f.data.toString('hex')]; }),
    [[0, '0102']], 'bytes before the first FEND are ignored');
  eq(d.push(hex('c000dbdcdbddc0')).map(function (f) { return f.data.toString('hex'); }),
    ['c0db'], 'escapes are undone');
  eq(d.push(hex('c00601c0c0c00002c0')).map(function (f) { return [f.type, f.data.toString('hex')]; }),
    [[6, '01'], [0, '02']], 'back-to-back frames and empty frames');
  eq(d.push(hex('c00001')).length, 0, 'half a frame gives nothing yet');
  eq(d.push(hex('02c0')).map(function (f) { return f.data.toString('hex'); }), ['0102'], 'a frame split over two chunks');
  eq(d.push(hex('c000db01c0')).length, 0, 'a frame with an invalid escape is dropped');
  eq(d.push(hex('c000dbc0')).length, 0, 'a frame that ends in the middle of an escape is dropped');
  const big = Buffer.concat([hex('c000'), Buffer.alloc(600, 1), hex('c0')]);
  eq(d.push(big).length, 0, 'a frame over 512 bytes is dropped');
  eq(d.push(hex('0003c0')).map(function (f) { return f.data.toString('hex'); }), ['03'], 'the decoder recovers after a dropped frame');

  const radio = { freqHz: 869618000, bwHz: 62500, sf: 8, cr: 8 };
  eq(kiss.encodeRadio(radio).toString('hex'), '5051d53324f400000808', 'radio parameters are Hz, Hz, SF, CR, little-endian');
  eq(kiss.decodeRadio(kiss.encodeRadio(radio)), radio, 'radio parameters round-trip');
  eq(kiss.decodeRadio(hex('0102')), null, 'a short Radio response is refused');
  eq(kiss.decodeRxMeta(hex('f49c')), { snr: -3, rssi: -100 }, 'RxMeta is SNR x4 and RSSI, both signed');
  eq(kiss.decodeRxMeta(hex('f4')), null, 'a short RxMeta is refused');
}

console.log('\nPacket parsing');
ADVERTS.forEach(function (a) {
  const p = packet.parsePacket(hex(a.raw));
  assert(p !== null, a.label + ': parses');
  if (!p) return;
  eq([p.payloadName, p.routeName, p.payloadVersion], ['ADVERT', a.routeName, 0], a.label + ': header');
  eq(p.transportCodes, a.transportCodes, a.label + ': transport codes');
  eq([p.hashSize, p.hopCount, p.path], [a.hashSize, a.path.length, a.path], a.label + ': path');
  const adv = packet.parseAdvert(p.payload);
  eq([adv.pubKey, adv.timestamp, adv.typeName, adv.name], [a.pubKey, a.timestamp, 'repeater', a.name], a.label + ': advert fields');
  eq([adv.lat, adv.lon], [a.lat, a.lon], a.label + ': position');
  assert(packet.verifyAdvert(adv), a.label + ': signature verifies');
});
{
  const raw = hex(ADVERTS[0].raw);
  const tampered = Buffer.from(raw);
  tampered[tampered.length - 1] ^= 0x01;   // last byte of the name
  assert(!packet.verifyAdvert(packet.parseAdvert(packet.parsePacket(tampered).payload)), 'a changed name fails the signature');
  assert(!packet.verifyAdvert(null), 'no advert fails the signature');

  eq(packet.parsePacket(hex('')), null, 'no bytes is not a packet');
  eq(packet.parsePacket(hex('11')), null, 'a header alone is not a packet');
  eq(packet.parsePacket(hex('11c1aabbccdd')), null, 'the reserved path hash size is refused');
  eq(packet.parsePacket(hex('1103aabb')), null, 'a path longer than the packet is refused');
  eq(packet.parsePacket(hex('10aabb')), null, 'transport codes cut short are refused');
  eq(packet.parsePacket(Buffer.concat([hex('1100'), Buffer.alloc(185)])), null, 'a payload over 184 bytes is refused');
  eq(packet.parsePacket(hex('1500aa')).payloadName, 'GRP_TXT', 'payload type names');
  eq(packet.parsePacket(hex('3100aa')).payloadName, '0xc', 'a reserved payload type is shown as its number');
  eq(packet.parseAdvert(hex('00')), null, 'a short advert payload is refused');
  const bare = packet.parseAdvert(Buffer.alloc(100));
  eq([bare.name, bare.lat, bare.typeName], ['', null, 'unknown'], 'an advert without appdata has no name, position or type');
  const noPos = packet.parseAdvert(Buffer.concat([Buffer.alloc(100), hex('81'), Buffer.from('Abe\u0000\u0000')]));
  eq([noPos.typeName, noPos.name, noPos.lat], ['chat', 'Abe', null], 'a name without a position, zero padding dropped');
  const cutPos = packet.parseAdvert(Buffer.concat([Buffer.alloc(100), hex('9201020304')]));
  eq([cutPos.typeName, cutPos.lat, cutPos.name], ['repeater', null, ''], 'a position cut short is left out');

  ADVERTS.forEach(function (a) {
    eq(packet.encodePacket(packet.parsePacket(hex(a.raw))).toString('hex'), a.raw, a.label + ': encodes back to the same bytes');
  });
  eq(packet.encodePacket({ routeType: packet.ROUTE.DIRECT, payloadType: packet.PAYLOAD.ANON_REQ, payload: hex('aabb') }).toString('hex'),
    '1e00aabb', 'a zero-hop direct packet is header, an empty path and the payload');
  const cannotEncode = function (p) { try { packet.encodePacket(p); return false; } catch (e) { return true; } };
  assert(cannotEncode({ routeType: packet.ROUTE.TRANSPORT_FLOOD, payloadType: 0, payload: hex('aa') }), 'a transport route without codes is refused');
  assert(cannotEncode({ routeType: packet.ROUTE.FLOOD, payloadType: 0, transportCodes: [1, 2], payload: hex('aa') }), 'codes on a plain route are refused');
  assert(cannotEncode({ routeType: packet.ROUTE.FLOOD, payloadType: 0, hashSize: 2, path: ['aa'], payload: hex('aa') }), 'a path hash of the wrong size is refused');
  assert(cannotEncode({ routeType: packet.ROUTE.FLOOD, payloadType: 0, path: ['zz'], payload: hex('aa') }), 'a path hash that is not hex is refused');
  assert(cannotEncode({ routeType: packet.ROUTE.FLOOD, payloadType: 0, hashSize: 4, payload: hex('aa') }), 'a hash size over 3 is refused');
  assert(cannotEncode({ routeType: packet.ROUTE.FLOOD, payloadType: 0, hashSize: 3, path: new Array(22).fill('aabbcc'), payload: hex('aa') }), 'a path over 64 bytes is refused');
  assert(cannotEncode({ routeType: packet.ROUTE.FLOOD, payloadType: 0, payload: Buffer.alloc(185) }), 'a payload over 184 bytes is refused');

  const tx = function (h) { return packet.lastTransmitter(packet.parsePacket(hex(h))); };
  eq(tx(ADVERTS[3].raw), { kind: 'hop', hash: '1a' }, 'a flood packet was sent by its last hop');
  eq(tx(ADVERTS[2].raw), { kind: 'hop', hash: 'e5c0e0' }, 'the last hop keeps its hash size');
  eq(tx('1500aa'), { kind: 'origin', hash: null }, 'a flood packet without hops was sent by its originator');
  eq(tx(ADVERTS[0].raw), { kind: 'origin', hash: null }, 'a zero-hop direct advert was sent by its originator');
  eq(tx('0a00aabb'), { kind: 'unknown', hash: null }, 'a direct packet does not say who sent it');
  eq(tx('0a01ccaabb'), { kind: 'unknown', hash: null }, 'a direct packet with a route left does not either');
  eq(packet.lastTransmitter(null), null, 'no packet, no transmitter');
}

console.log('\nListener bookkeeping');
{
  const stats = listen.newStats();
  const feed = function (rawHex, snr) {
    const p = packet.parsePacket(hex(rawHex));
    const adv = p && p.payloadType === packet.PAYLOAD.ADVERT ? packet.parseAdvert(p.payload) : null;
    listen.account(stats, p, snr == null ? null : { snr: snr, rssi: -90 }, adv);
  };
  feed(ADVERTS[0].raw, 5.5);
  feed(ADVERTS[0].raw, 7.25);
  feed(ADVERTS[3].raw, -2);
  feed('15011aaa', -4);
  feed('1500aa', null);
  listen.account(stats, null, null, null);
  eq([stats.total, stats.malformed], [6, 1], 'totals count the unparseable ones too');
  eq(stats.byType, { ADVERT: 3, GRP_TXT: 2 }, 'packets are counted by payload type');
  eq(stats.directAdverts[ADVERTS[0].pubKey], { name: 'DK_5700_Svendborg_N', typeName: 'repeater', count: 2, bestSnr: 7.25 },
    'a zero-hop advert makes its sender a direct neighbour, with the best SNR');
  eq(Object.keys(stats.directAdverts).length, 1, 'an advert that came through a hop is not a direct neighbour');
  eq(stats.lastHops, { '1a': { count: 2, bestSnr: -2 } }, 'the last hop of flood packets is heard directly');
  const text = listen.summarize(stats);
  assert(text.indexOf('Heard 6 packets (1 not parseable).') >= 0, 'the summary gives the totals');
  assert(text.indexOf('"DK_5700_Svendborg_N" fc7932c3  x2  best snr 7.3') >= 0, 'the summary lists direct neighbours');
  assert(text.indexOf('1a  x2  best snr -2.0') >= 0, 'the summary lists last hops');
  assert(listen.summarize(listen.newStats()).indexOf('by their own advert: none') >= 0, 'an empty summary says none');

  const p = packet.parsePacket(hex(ADVERTS[3].raw));
  const adv = packet.parseAdvert(p.payload);
  const line = listen.describe(p, { snr: -2, rssi: -101 }, adv, true);
  assert(/^ADVERT\s+FLOOD\s+hops\s+1\s+rssi -101 snr -2\.0\s+path 1a\s+\| repeater "DK_1100_Østegade_Repea" bc88cc1c \(signature ok\)$/.test(line),
    'a heard advert is one line: ' + line);
  assert(listen.describe(p, null, adv, false).indexOf('rssi ? snr ?') >= 0 &&
    listen.describe(p, null, adv, false).indexOf('SIGNATURE BAD') >= 0, 'missing signal and a bad signature are shown');
  eq(listen.radioText({ freqHz: 869618000, bwHz: 62500, sf: 8, cr: 5 }), '869.618 MHz, 62.5 kHz, SF8, CR5', 'radio settings as text');
  assert(listen.radioText({ freqHz: 0, bwHz: 0, sf: 0, cr: 0 }).indexOf('not set by a host yet') === 0,
    'the all-zero answer of a fresh modem is not shown as a real setting');

  const args = listen.parseArgs(['--port', '/dev/x', '--seconds', '30']);
  eq(args, { port: '/dev/x', seconds: 30, freq: 869.618, bw: 62.5, sf: 8, cr: 8, hex: false }, 'arguments with defaults');
  eq(listen.parseArgs(['--port', '/dev/x', '--hex']).hex, true, '--hex asks for the packet bytes');
  const want = listen.wantedRadio(args);
  eq(want, { freqHz: 869618000, bwHz: 62500, sf: 8, cr: 8 }, 'the settings to send, with a real coding rate');
  assert(!listen.sameRadio({ freqHz: 0, bwHz: 0, sf: 0, cr: 0 }, want), 'a fresh modem always gets its settings sent');
  assert(!listen.sameRadio({ freqHz: 869618000, bwHz: 62500, sf: 8, cr: 0 }, want), 'a coding rate of 0 is corrected');
  assert(listen.sameRadio({ freqHz: 869618000, bwHz: 62500, sf: 8, cr: 8 }, want), 'matching settings are left alone');
  eq(listen.wantedRadio(listen.parseArgs(['--port', '/dev/x', '--cr', '5', '--sf', '10'])).cr, 5, 'the coding rate can be chosen');
  const bad = function (argv) { try { listen.parseArgs(argv); return false; } catch (e) { return true; } };
  assert(bad([]), 'a missing port is refused');
  assert(bad(['--port', '/dev/x', '--seconds', '0']), 'zero seconds is refused');
  assert(bad(['--port', '/dev/x', '--cr', '0']), 'a coding rate outside 5 to 8 is refused');
  assert(bad(['--port', '/dev/x', '--sf', '13']), 'a spreading factor outside 5 to 12 is refused');
  assert(bad(['--port', '/dev/x', '--bogus']), 'an unknown argument is refused');
}

console.log('\nSerial wrapper');
function fakePort() {
  const calls = [];
  const stream = new EventEmitter();
  stream.destroy = function () { calls.push('destroy'); };
  const fsFake = {
    constants: { O_RDWR: 2, O_NOCTTY: 0x20000 },
    openSync: function (p, flags) { calls.push('open ' + p + ' ' + flags); return 7; },
    closeSync: function (fd) { calls.push('close ' + fd); },
    writeSync: function (fd, buf) { calls.push('write ' + fd + ' ' + buf.toString('hex')); },
    createReadStream: function (p, opts) { calls.push('stream fd ' + opts.fd + ' autoClose ' + opts.autoClose); return stream; },
  };
  return { calls: calls, stream: stream, fs: fsFake };
}
async function serialTests() {
  eq(serial.sttyArgs('/dev/x').slice(1), ['/dev/x', '115200', 'raw', '-echo', 'clocal'], 'stty sets raw mode at 115200, never 1200');

  let f = fakePort();
  let modem = serial.openModem('/dev/x', { fs: f.fs, stty: function (p) { f.calls.push('stty ' + p); } });
  eq(f.calls, ['open /dev/x ' + (2 | 0x20000), 'stty /dev/x', 'stream fd 7 autoClose false'],
    'the port is opened first, then put in raw mode, then read');
  const got = [];
  const off = modem.onFrame(function (fr) { got.push(fr.type + ':' + fr.data.toString('hex')); });
  f.stream.emit('data', hex('c00001'));
  f.stream.emit('data', hex('02c0c00697c0'));
  eq(got, ['0:0102', '6:97'], 'frames reach the listener, also when split over reads');
  off();
  f.stream.emit('data', hex('c00003c0'));
  eq(got.length, 2, 'an unsubscribed listener gets nothing more');
  modem.write(hex('c0c0'));
  modem.close();
  eq(f.calls.slice(3), ['write 7 c0c0', 'destroy', 'close 7'], 'write goes to the port, close stops the read and closes it');

  f = fakePort();
  let threw = '';
  try { serial.openModem('/dev/x', { fs: f.fs, stty: function () { throw new Error('boom'); } }); } catch (e) { threw = e.message; }
  assert(threw.indexOf('raw mode') >= 0 && f.calls.indexOf('close 7') >= 0, 'a port that cannot be set to raw mode is closed again');

  f = fakePort();
  modem = serial.openModem('/dev/x', { fs: f.fs, stty: function () {} });
  let pending = serial.hardwareRequest(modem, kiss.HW.GET_VERSION, null, { timeoutMs: 200 });
  eq(f.calls[f.calls.length - 1], 'write 7 c00611c0', 'a request is written as a SetHardware frame');
  f.stream.emit('data', hex('c006f9f49cc0'));        // an unrelated RxMeta first
  f.stream.emit('data', hex('c006910200c0'));
  eq((await pending).toString('hex'), '0200', 'the matching response resolves the request, others are skipped');

  pending = serial.hardwareRequest(modem, kiss.HW.SET_RADIO, kiss.encodeRadio({ freqHz: 1, bwHz: 2, sf: 8, cr: 5 }),
    { expect: kiss.HW_RESP.OK, timeoutMs: 200 });
  f.stream.emit('data', hex('c006f0c0'));
  eq((await pending).length, 0, 'a request can wait for the generic OK instead');

  pending = serial.hardwareRequest(modem, kiss.HW.GET_RADIO, null, { timeoutMs: 200 });
  f.stream.emit('data', hex('c006f105c0'));
  let msg = '';
  try { await pending; } catch (e) { msg = e.message; }
  assert(msg.indexOf('modem error 0x5') >= 0, 'an Error response rejects the request: ' + msg);

  msg = '';
  try { await serial.hardwareRequest(modem, kiss.HW.PING, null, { timeoutMs: 20 }); } catch (e) { msg = e.message; }
  assert(msg.indexOf('no answer to SetHardware 0x17') >= 0, 'no response rejects after the timeout: ' + msg);
  const before = got.length;
  f.stream.emit('data', hex('c00697c0'));
  eq(got.length, before, 'a late response after the timeout is ignored');

  // A modem whose output queue is full answers only the third ping.
  f = fakePort();
  modem = serial.openModem('/dev/x', { fs: f.fs, stty: function () {} });
  let pings = 0;
  const realWrite = f.fs.writeSync;
  f.fs.writeSync = function (fd, buf) {
    realWrite(fd, buf);
    if (buf.toString('hex') === 'c00617c0' && ++pings === 3) {
      setImmediate(function () { f.stream.emit('data', hex('c00697c0')); });
    }
  };
  eq(await serial.waitForModem(modem, { timeoutMs: 15 }), 3, 'the modem is pinged again until it answers');
  f.fs.writeSync = realWrite;
  pings = f.calls.length;
  msg = '';
  try { await serial.waitForModem(modem, { tries: 2, timeoutMs: 15 }); } catch (e) { msg = e.message; }
  assert(msg.indexOf('did not answer 2 pings') >= 0 && f.calls.length === pings + 2,
    'a modem that never answers is given up on after the last try: ' + msg);
}

serialTests().then(function () {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) process.exit(1);
}, function (e) {
  console.error('test crashed: ' + (e && e.stack || e));
  process.exit(1);
});
