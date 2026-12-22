#!/usr/bin/env node
/* === CoreScope — tools/gateway-proto/crosscheck.js === */
'use strict';

// Step 2 of the gateway prototype: check mc-crypto.js against real firmware.
// The KISS modem runs the firmware's own key exchange, encryptThenMAC and
// MACThenDecrypt on request, so its answers are the reference. Nothing is
// transmitted on the radio.
//
//   node tools/gateway-proto/crosscheck.js --port /dev/cu.usbmodem101 [--vectors]
//
// --vectors also prints the modem's answers for a fixed key, as test vectors.

const kiss = require('./kiss');
const { openModem, hardwareRequest, waitForModem } = require('./serial');
const { createMeshCrypto } = require('./mc-crypto');
const provider = require('./node-provider');
const { concat, toHex, fromHex, equal } = require('./bytes');

// SetHardware sub-commands only this tool uses.
const HW_VERIFY_SIGNATURE = 0x03;

const PLAINTEXT_LENGTHS = [1, 4, 15, 16, 17, 32, 100];
const VECTOR_KEY = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');

function pattern(length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 7 + 1) & 0xFF;
  return out;
}

// Runs the checks. `ask(sub, data)` sends one SetHardware request and
// resolves with the answer's data. Returns { results: [{name, ok}], vectors }.
async function runChecks(ask, mc, random) {
  const results = [];
  const check = function (name, ok) { results.push({ name: name, ok: !!ok }); };

  const modemPub = await ask(kiss.HW.GET_IDENTITY);
  const ours = await mc.identityFromSeed(await random(32));

  const theirSecret = await ask(kiss.HW.KEY_EXCHANGE, ours.pubKey);
  const ourSecret = await mc.sharedSecret(ours, modemPub);
  check('key exchange gives the same shared secret on both sides', equal(theirSecret, ourSecret));

  const data = pattern(40);
  const verdict = await ask(HW_VERIFY_SIGNATURE, concat(ours.pubKey, await mc.sign(ours, data), data));
  check('the modem accepts our signature', verdict.length === 1 && verdict[0] === 1);

  const key = await random(32);
  for (let i = 0; i < PLAINTEXT_LENGTHS.length; i++) {
    const n = PLAINTEXT_LENGTHS[i];
    const plain = pattern(n);
    const mine = await mc.encryptThenMac(key, plain);
    const theirs = await ask(kiss.HW.ENCRYPT_DATA, concat(key, plain));
    check('encryptThenMAC, ' + n + ' bytes', equal(mine, theirs));
    const back = await ask(kiss.HW.DECRYPT_DATA, concat(key, mine));
    const opened = await mc.macThenDecrypt(key, theirs);
    check('MACThenDecrypt, ' + n + ' bytes', opened !== null && equal(back, opened) && equal(opened.subarray(0, n), plain));
  }

  const vectors = [];
  for (let i = 0; i < PLAINTEXT_LENGTHS.length; i++) {
    const plain = pattern(PLAINTEXT_LENGTHS[i]);
    vectors.push({ plain: toHex(plain), sealed: toHex(await ask(kiss.HW.ENCRYPT_DATA, concat(VECTOR_KEY, plain))) });
  }
  return { results: results, vectors: vectors };
}

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--port');
  if (at < 0 || !argv[at + 1]) throw new Error('--port is required');
  const modem = openModem(argv[at + 1]);
  await waitForModem(modem);
  const ask = function (sub, data) { return hardwareRequest(modem, sub, data); };
  const out = await runChecks(ask, createMeshCrypto(provider), provider.randomBytes);
  modem.close();

  let failed = 0;
  out.results.forEach(function (r) {
    if (!r.ok) failed++;
    console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.name);
  });
  if (argv.indexOf('--vectors') >= 0) {
    console.log('\nencryptThenMAC by the modem, key ' + toHex(VECTOR_KEY) + ':');
    out.vectors.forEach(function (v) { console.log("  ['" + v.plain + "', '" + v.sealed + "'],"); });
  }
  console.log('\n' + (out.results.length - failed) + ' of ' + out.results.length + ' checks agree with the firmware');
  process.exit(failed ? 1 : 0);
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('crosscheck: ' + e.message);
    process.exit(1);
  });
}

module.exports = { runChecks, pattern, PLAINTEXT_LENGTHS, VECTOR_KEY };
