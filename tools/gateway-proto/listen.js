#!/usr/bin/env node
/* === CoreScope — tools/gateway-proto/listen.js === */
'use strict';

// Step 1 of the gateway prototype: listen only. Talks to a radio running the
// MeshCore KISS modem firmware, makes sure it is on the mesh's radio
// settings, and prints every packet it hears. Nothing is transmitted.
//
//   node tools/gateway-proto/listen.js --port /dev/cu.usbmodem101 [--seconds 120]
//       [--freq 869.618] [--bw 62.5] [--sf 8] [--cr 8] [--hex]
//
// --hex adds each packet's bytes to its line.
//
// The modem reports its radio settings as all zeros until a host has set
// them (examples/kiss_modem/KissModem.cpp: `_config = {0, 0, 0, 0, 0}`),
// while the radio itself runs on the build's defaults. So all four are
// always sent. The coding rate only matters for sending: a LoRa receiver
// takes it from each packet's header.

const kiss = require('./kiss');
const packet = require('./packet');
const { openModem, hardwareRequest, waitForModem } = require('./serial');

function parseArgs(argv) {
  const args = { port: null, seconds: 120, freq: 869.618, bw: 62.5, sf: 8, cr: 8, hex: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === '--port') { args.port = v; i++; }
    else if (a === '--hex') { args.hex = true; }
    else if (a === '--seconds') { args.seconds = Number(v); i++; }
    else if (a === '--freq') { args.freq = Number(v); i++; }
    else if (a === '--bw') { args.bw = Number(v); i++; }
    else if (a === '--sf') { args.sf = Number(v); i++; }
    else if (a === '--cr') { args.cr = Number(v); i++; }
    else throw new Error('unknown argument: ' + a);
  }
  if (!args.port) throw new Error('--port is required');
  if (!(args.seconds > 0)) throw new Error('--seconds must be a positive number');
  if (!(args.sf >= 5 && args.sf <= 12)) throw new Error('--sf must be 5 to 12');
  if (!(args.cr >= 5 && args.cr <= 8)) throw new Error('--cr must be 5 to 8');
  return args;
}

function radioText(r) {
  if (!r.freqHz) return 'not set by a host yet (the modem runs on its build defaults)';
  return (r.freqHz / 1e6).toFixed(3) + ' MHz, ' + (r.bwHz / 1e3) + ' kHz, SF' + r.sf + ', CR' + r.cr;
}

// The settings to send for these arguments.
function wantedRadio(args) {
  return { freqHz: Math.round(args.freq * 1e6), bwHz: Math.round(args.bw * 1e3), sf: args.sf, cr: args.cr };
}

function sameRadio(a, b) {
  return a.freqHz === b.freqHz && a.bwHz === b.bwHz && a.sf === b.sf && a.cr === b.cr;
}

// One line per heard packet.
function describe(pkt, meta, advert, advertOk) {
  const signal = meta ? ('rssi ' + meta.rssi + ' snr ' + meta.snr.toFixed(1)) : 'rssi ? snr ?';
  let line = pkt.payloadName.padEnd(10) + ' ' + pkt.routeName.padEnd(16) +
    ' hops ' + String(pkt.hopCount).padStart(2) + '  ' + signal;
  if (pkt.hopCount > 0) line += '  path ' + pkt.path.join(',');
  if (advert) {
    line += '  | ' + advert.typeName + ' "' + advert.name + '" ' + advert.pubKey.slice(0, 8) +
      (advertOk ? ' (signature ok)' : ' (SIGNATURE BAD)');
  }
  return line;
}

function summarize(stats) {
  const lines = [];
  lines.push('');
  lines.push('Heard ' + stats.total + ' packets (' + stats.malformed + ' not parseable).');
  Object.keys(stats.byType).sort().forEach(function (k) {
    lines.push('  ' + k.padEnd(10) + ' ' + stats.byType[k]);
  });
  const origins = Object.keys(stats.directAdverts);
  lines.push('');
  lines.push('Nodes heard directly, by their own advert: ' + (origins.length || 'none'));
  origins.forEach(function (pk) {
    const o = stats.directAdverts[pk];
    lines.push('  ' + o.typeName.padEnd(8) + ' "' + o.name + '" ' + pk.slice(0, 8) +
      '  x' + o.count + '  best snr ' + o.bestSnr.toFixed(1));
  });
  const hops = Object.keys(stats.lastHops);
  lines.push('');
  lines.push('Last hops heard directly (path hash only): ' + (hops.length || 'none'));
  hops.sort(function (a, b) { return stats.lastHops[b].count - stats.lastHops[a].count; }).forEach(function (h) {
    const o = stats.lastHops[h];
    lines.push('  ' + h + '  x' + o.count + '  best snr ' + o.bestSnr.toFixed(1));
  });
  return lines.join('\n');
}

// Folds one heard packet into the running totals. Pure, so it is tested.
function account(stats, pkt, meta, advert) {
  stats.total++;
  if (!pkt) { stats.malformed++; return; }
  stats.byType[pkt.payloadName] = (stats.byType[pkt.payloadName] || 0) + 1;
  const snr = meta ? meta.snr : -Infinity;
  const tx = packet.lastTransmitter(pkt);
  if (tx.kind === 'origin' && advert) {
    const o = stats.directAdverts[advert.pubKey] ||
      (stats.directAdverts[advert.pubKey] = { name: advert.name, typeName: advert.typeName, count: 0, bestSnr: -Infinity });
    o.count++;
    o.bestSnr = Math.max(o.bestSnr, snr);
  } else if (tx.kind === 'hop') {
    const o = stats.lastHops[tx.hash] || (stats.lastHops[tx.hash] = { count: 0, bestSnr: -Infinity });
    o.count++;
    o.bestSnr = Math.max(o.bestSnr, snr);
  }
}

function newStats() {
  return { total: 0, malformed: 0, byType: {}, directAdverts: {}, lastHops: {} };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const modem = openModem(args.port);
  const log = function (s) { console.log(new Date().toISOString().slice(11, 19) + '  ' + s); };

  await waitForModem(modem);
  const version = await hardwareRequest(modem, kiss.HW.GET_VERSION);
  const identity = await hardwareRequest(modem, kiss.HW.GET_IDENTITY);
  log('modem answers: KISS firmware version ' + version[0] + ', public key ' + identity.toString('hex').slice(0, 8) + '…');

  let radio = kiss.decodeRadio(await hardwareRequest(modem, kiss.HW.GET_RADIO));
  log('radio was:  ' + radioText(radio));
  const want = wantedRadio(args);
  if (!sameRadio(radio, want)) {
    await hardwareRequest(modem, kiss.HW.SET_RADIO, kiss.encodeRadio(want), { expect: kiss.HW_RESP.OK });
    radio = kiss.decodeRadio(await hardwareRequest(modem, kiss.HW.GET_RADIO));
    log('radio set:  ' + radioText(radio));
  }
  log('listening for ' + args.seconds + ' s (nothing is sent) …');

  const stats = newStats();
  let pending = null;   // a Data frame waiting for its RxMeta
  const flush = function (meta) {
    if (!pending) return;
    const pkt = packet.parsePacket(pending);
    const advert = pkt && pkt.payloadType === packet.PAYLOAD.ADVERT ? packet.parseAdvert(pkt.payload) : null;
    const advertOk = advert ? packet.verifyAdvert(advert) : false;
    account(stats, pkt, meta, advertOk ? advert : null);
    log(pkt ? describe(pkt, meta, advert, advertOk) + (args.hex ? '  hex ' + pending.toString('hex') : '')
      : ('unparseable ' + pending.length + ' bytes: ' + pending.toString('hex')));
    pending = null;
  };
  modem.onFrame(function (frame) {
    if (frame.type === kiss.CMD_DATA) {
      flush(null);
      pending = frame.data;
    } else if (frame.type === kiss.CMD_SET_HARDWARE && frame.data[0] === kiss.HW_RESP.RX_META) {
      flush(kiss.decodeRxMeta(frame.data.subarray(1)));
    }
  });

  await new Promise(function (resolve) { setTimeout(resolve, args.seconds * 1000); });
  flush(null);
  console.log(summarize(stats));
  modem.close();
  process.exit(0);   // the port's blocking read would otherwise keep the process alive
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('listen: ' + e.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, describe, summarize, account, newStats, radioText, wantedRadio, sameRadio };
