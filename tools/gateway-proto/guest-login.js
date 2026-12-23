#!/usr/bin/env node
/* === CoreScope — tools/gateway-proto/guest-login.js === */
'use strict';

// Step 3 of the gateway prototype: a guest login to a repeater, then its
// status and base telemetry. The KISS modem is only the radio. The key used
// here is a throwaway made for this run, the packets are built and opened in
// this script, and nothing is stored.
//
//   node tools/gateway-proto/guest-login.js --port /dev/cu.usbmodem101 --to <public key, 64 hex>
//       [--flood] [--clock] [--wait 20] [--freq 869.618] [--bw 62.5] [--sf 8] [--cr 8]
//
// --clock sends only the password-free clock request (ANON_REQ type BASIC)
// and prints the answer: a reachability check that no password can block.
//
// What goes on air (examples/simple_repeater/MyMesh.cpp, src/Mesh.cpp):
//  1. An ANON_REQ login with a blank password, DIRECT with no hops: only a
//     repeater in range hears it, and nobody relays it. A new client has no
//     out_path, so the repeater floods its RESPONSE back once.
//     --flood floods the login instead, for a repeater out of direct range;
//     the answer is then a flooded PATH return that carries the RESPONSE.
//  2. A PATH with the route back to us, so the repeater answers the requests
//     DIRECT (onPeerPathRecv stores it and sends nothing back).
//  3. REQ GET_STATUS, then REQ GET_TELEMETRY_DATA, DIRECT. Guests may ask
//     for both; a guest gets the base telemetry only.
// TX power stays at the build default: SetRadio does not change it.
//
// A blank password only gives guest while the repeater's admin password is
// not blank. If it is blank, the repeater saves this throwaway key as an
// admin; the script then stops after the login and prints the key, so the
// owner can remove it with `setperm <key> 0`.

const mr = require('../../public/mesh-remote.js');
const dg = require('./datagram');
const { createMeshCrypto } = require('./mc-crypto');
const provider = require('./node-provider');
const { toHex, fromHex } = require('./bytes');
const { openRadioSession } = require('./radio-session');

function parseTarget(hex) {
  const s = String(hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error('--to must be the repeater\'s full public key, 64 hex digits');
  return fromHex(s);
}

function parseArgs(argv) {
  const args = { port: null, to: null, flood: false, clock: false, wait: 20, freq: 869.618, bw: 62.5, sf: 8, cr: 8 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === '--port') { args.port = v; i++; }
    else if (a === '--to') { args.to = v; i++; }
    else if (a === '--flood') { args.flood = true; }
    else if (a === '--clock') { args.clock = true; }
    else if (a === '--wait') { args.wait = Number(v); i++; }
    else if (a === '--freq') { args.freq = Number(v); i++; }
    else if (a === '--bw') { args.bw = Number(v); i++; }
    else if (a === '--sf') { args.sf = Number(v); i++; }
    else if (a === '--cr') { args.cr = Number(v); i++; }
    else throw new Error('unknown argument: ' + a);
  }
  if (!args.port) throw new Error('--port is required');
  args.to = parseTarget(args.to);
  if (!(args.wait > 0)) throw new Error('--wait must be a positive number of seconds');
  if (!(args.sf >= 5 && args.sf <= 12)) throw new Error('--sf must be 5 to 12');
  if (!(args.cr >= 5 && args.cr <= 8)) throw new Error('--cr must be 5 to 8');
  return args;
}

// --- routes, packets and answers: the one implementation is
// public/mesh-remote.js, which the browser uses. The builders return a
// Buffer here, for the serial and KISS code. ---

const { NO_HOPS, routeFromBytes, routeToBytes, readReply, loginAnswer, loginRoutes, answers } = mr;

function routeText(route) {
  return route.hops.length ? route.hops.join(' > ') : 'no hops (in direct range)';
}

function asBuffer(build) {
  return async function () { return Buffer.from(await build.apply(null, arguments)); };
}

// password: optional, text or bytes; blank asks for guest access. The
// plaintext copy is zeroed once sealed.
const buildLogin = asBuffer(mr.buildLogin);
// A password-free anonymous request (DIRECT only); nothing is stored on the repeater.
const buildAnonRequest = asBuffer(mr.buildAnonRequest);
// A PATH that tells the target how to reach us (`back`), sent along `to`.
const buildPath = asBuffer(mr.buildPath);
// A CLI command (admins only), sent DIRECT along `to`.
const buildCli = asBuffer(mr.buildCli);
const buildRequest = asBuffer(mr.buildRequest);

function statusText(s) {
  const up = s.upTimeSecs;
  return [
    'battery ' + (s.battMilliVolts / 1000).toFixed(2) + ' V',
    'uptime ' + Math.floor(up / 86400) + 'd ' + Math.floor((up % 86400) / 3600) + 'h ' + Math.floor((up % 3600) / 60) + 'm',
    'noise floor ' + s.noiseFloor + ' dBm',
    'last rssi ' + s.lastRssi + ' snr ' + s.lastSnr.toFixed(1),
    'packets in ' + s.packetsRecv + ' out ' + s.packetsSent,
    'tx airtime ' + s.airTimeSecs + ' s, rx airtime ' + s.rxAirTimeSecs + ' s',
    'sent flood/direct ' + s.sentFlood + '/' + s.sentDirect + ', recv flood/direct ' + s.recvFlood + '/' + s.recvDirect,
    'tx queue ' + s.txQueueLen + ', errors ' + s.errEvents + ', rx errors ' + s.recvErrors,
  ];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const log = function (s) { console.log(new Date().toISOString().slice(11, 19) + '  ' + s); };
  const mc = createMeshCrypto(provider);
  const target = args.to;
  const me = await mr.newIdentityFor(mc, target);   // throwaway, never stored, its hash not the target's
  const secret = await mc.sharedSecret(me, target);
  log('target ' + toHex(target).slice(0, 8) + '…, throwaway client key ' + toHex(me.pubKey).slice(0, 8) + '…');

  const session = await openRadioSession({
    port: args.port, radio: args, targetHex: toHex(target), log: log,
    read: function (pkt) { return readReply(mc, pkt, me, target, secret); },
  });
  const waitFor = session.waitFor;
  const send = session.send;
  const finish = function (code) { session.close(); process.exit(code); };
  const random4 = function () { return provider.randomBytes(4); };

  if (args.clock) {
    // No password: an answer proves our packet reached the target and that
    // we heard its reply, whatever its passwords are.
    const clockTag = Math.floor(Date.now() / 1000);
    const clockAnswer = waitFor(function (r) { return answers(r, clockTag) ? r : null; }, args.wait);
    await send(await buildAnonRequest(mc, me, target, secret, NO_HOPS, clockTag, dg.ANON_REQ_TYPE.BASIC, NO_HOPS),
      'clock request (anonymous, direct, no hops; answer direct)');
    const ca = await clockAnswer;
    const c = ca && dg.parseClockResponse(ca.response);
    if (!c) {
      log('no clock answer in ' + args.wait + ' s.');
      return finish(1);
    }
    log('CLOCK ANSWER' + (ca.via ? ' (came back by flood: ' + routeText(ca.via) + ')' : ' (came back direct)') +
      ': its clock ' + new Date(c.clock * 1000).toISOString() + ' (ours minus its: ' + (Math.floor(Date.now() / 1000) - c.clock) +
      ' s), forwarding ' + (c.forwardingDisabled ? 'DISABLED' : 'enabled') + (c.bridge ? ', bridge ' + c.bridge : ''));
    return finish(0);
  }

  // 1. Login.
  let tag = Math.floor(Date.now() / 1000);
  const loginWait = waitFor(loginAnswer, args.wait);
  await send(await buildLogin(mc, me, target, secret, tag, args.flood),
    'login (' + (args.flood ? 'flood' : 'direct, no hops') + ', blank password)');
  const got = await loginWait;
  if (!got) {
    log('no login answer in ' + args.wait + ' s.');
    log('heard ' + session.stats.relayedByTargetHash + ' packet(s) relayed by a node whose hash matches the target.');
    log('possible reasons: a guest password is set, out of direct range (try --flood), or it is not a repeater or room server.');
    log('--clock checks reachability without any password: if that is answered, the blank login was refused.');
    return finish(1);
  }
  const l = got.login;
  log('LOGIN OK: role ' + l.role + (l.isAdmin ? ' (ADMIN)' : '') + ', permissions 0x' + l.permissions.toString(16) +
    ', firmware level ' + l.firmwareLevel + ', its clock ' + new Date(l.timestamp * 1000).toISOString() +
    ' (ours minus its: ' + (Math.floor(Date.now() / 1000) - l.timestamp) + ' s)');
  if (l.isAdmin) {
    log('WARNING: a blank password gave admin, so the repeater has saved this throwaway key as an admin.');
    log('Remove it on the repeater with: setperm ' + toHex(me.pubKey) + ' 0');
    log('Stopping here: step 3 is for guest access only.');
    return finish(2);
  }
  const routes = loginRoutes(got.reply);
  log('route to target: ' + routeText(routes.toTarget) + '; route back: ' + routeText(routes.back));

  // 2. Tell the target how to answer us directly.
  await send(await buildPath(mc, me, target, secret, routes.toTarget, routes.back, await random4()), 'path to us');
  await new Promise(function (resolve) { setTimeout(resolve, 500); });

  // 3. Status, then telemetry. Tags must rise for the replay check.
  const statusTag = ++tag;
  const statusAnswer = waitFor(function (r) { return answers(r, statusTag) ? r : null; }, args.wait);
  await send(await buildRequest(mc, me, target, secret, routes.toTarget, statusTag, dg.REQ_TYPE_GET_STATUS, await random4()), 'status request');
  const st = await statusAnswer;
  const status = st && dg.parseStatus(st.response);
  if (status) {
    log('STATUS' + (st.via ? ' (came back by flood: ' + routeText(st.via) + ')' : ' (came back direct)') + ':');
    statusText(status).forEach(function (s) { log('    ' + s); });
  } else {
    log('no status answer in ' + args.wait + ' s.');
  }

  const telemetryTag = ++tag;
  const telemetryAnswer = waitFor(function (r) { return answers(r, telemetryTag) ? r : null; }, args.wait);
  await send(await buildRequest(mc, me, target, secret, routes.toTarget, telemetryTag, dg.REQ_TYPE_GET_TELEMETRY_DATA, await random4()), 'telemetry request');
  const tm = await telemetryAnswer;
  if (tm) {
    log('TELEMETRY (Cayenne LPP, zero padding to a 16-byte block included): ' + toHex(tm.response.subarray(4)));
  } else {
    log('no telemetry answer in ' + args.wait + ' s.');
  }
  finish(status && tm ? 0 : 1);
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('guest-login: ' + e.message);
    process.exit(1);
  });
}

module.exports = {
  NO_HOPS, parseArgs, parseTarget, routeFromBytes, routeToBytes, routeText,
  buildLogin, buildAnonRequest, buildCli, buildPath, buildRequest,
  readReply, loginAnswer, loginRoutes, answers, statusText,
};
