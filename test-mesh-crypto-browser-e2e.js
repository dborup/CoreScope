/**
 * E2E (gateway downlink): MeshCore's cryptography in real browser
 * engines. CoreScope serves public/mesh-crypto.js and public/mesh-remote.js;
 * a blank page on the same origin loads them, and the code runs on that
 * engine's WebCrypto:
 *   1. selfTest passes: Ed25519 and X25519 from raw keys, AES-ECB built from
 *      AES-CBC, HMAC-SHA256, all checked against the firmware's vectors;
 *   2. the spec's example guest login and status request (§14) come out byte
 *      for byte;
 *   3. a repeater's telemetry answer, sealed with the other side's key,
 *      opens and decodes (Cayenne LPP);
 *   4. a throwaway key has the firmware's sizes.
 * That keys never reach storage is checked on the real node page, where the
 * rest of the app runs too (test-node-remote-e2e.js).
 * The keys are the firmware's lib/ed25519 test keys, not anyone's.
 *
 * Engines: BROWSERS=chromium,webkit,firefox (default chromium, the one CI
 * installs; the others need `npx playwright install <name>`).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 [BROWSERS=chromium,webkit] node test-mesh-crypto-browser-e2e.js
 */
'use strict';

const playwright = require('playwright');

const BASE = (process.env.BASE_URL || 'http://localhost:13581').replace(/\/$/, '');
const ENGINES = (process.env.BROWSERS || 'chromium').split(',').map(function (s) { return s.trim(); }).filter(Boolean);

const V = {
  seedA: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
  seedB: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  ts: 1796385600,
  // path length 0x40: no hops, 2-byte hashes
  guestLogin: '1e404f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6',
  statusReq: '0201d44f792eaef9afa7d7005c99cd690a35792ce0619b',
  lpp: '0174019c0167013a', // addVoltage(1, 4.123), addTemperature(1, 31.4)
};

let passed = 0, failed = 0;
function check(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}

async function runIn(name) {
  const type = playwright[name];
  if (!type) throw new Error('unknown engine ' + name);
  const browser = await type.launch(name === 'chromium'
    ? { headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] }
    : { headless: true });
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    // A blank page on CoreScope's origin (a secure context, as WebCrypto
    // needs); the scripts themselves come from the running server.
    await page.route(BASE + '/__mesh-crypto-test', function (r) {
      r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>mesh-crypto</title>' });
    });
    await page.goto(BASE + '/__mesh-crypto-test');
    await page.addScriptTag({ url: BASE + '/mesh-crypto.js' });
    await page.addScriptTag({ url: BASE + '/mesh-remote.js' });
    const r = await page.evaluate(async function (v) {
      const MC = window.MeshCrypto, MR = window.MeshRemote;
      const mc = MC.createMeshCrypto(MC.webCryptoProvider(window.crypto));
      const out = { engine: navigator.userAgent };
      out.selfTest = await MC.selfTest(window.crypto);
      const A = await mc.identityFromSeed(MC.fromHex(v.seedA));
      const B = await mc.identityFromSeed(MC.fromHex(v.seedB));
      const s = await mc.sharedSecret(A, B.pubKey);
      out.login = MC.toHex(await MR.buildLogin(mc, A, B.pubKey, s, v.ts, false, ''));
      out.status = MC.toHex(await MR.buildRequest(mc, A, B.pubKey, s, { hashSize: 1, hops: ['d4'] }, v.ts + 1,
        MR.REQ_TYPE_GET_STATUS, MC.fromHex('a1b2c3d4')));
      const sB = await mc.sharedSecret(B, A.pubKey);
      const answer = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
        payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, sB, MC.concat(MC.u32le(77), MC.fromHex(v.lpp))) });
      const reply = await MR.readReply(mc, MR.parsePacket(answer), A, B.pubKey, s);
      const t = reply && MR.answers(reply, 77) && MR.parseTelemetry(reply.response);
      out.telemetry = t ? t.fields.map(function (f) { return f.name + '=' + f.value; }) : null;
      const n = await mc.newIdentity();
      out.newKey = [n.seed.length, n.pubKey.length, n.prvKey.length];
      return out;
    }, V);
    console.log('\n=== ' + name + ' (' + (await browser.version()) + ') against ' + BASE + ' ===');
    check(r.selfTest === true, name + ': selfTest passes on this engine\'s WebCrypto');
    check(r.login === V.guestLogin, name + ': the spec\'s guest login, byte for byte');
    check(r.status === V.statusReq, name + ': the spec\'s status request, byte for byte');
    check(JSON.stringify(r.telemetry) === JSON.stringify(['voltage=4.12', 'temperature=31.4']),
      name + ': a sealed telemetry answer opens and decodes (got ' + JSON.stringify(r.telemetry) + ')');
    check(JSON.stringify(r.newKey) === '[32,32,64]', name + ': a throwaway key has the firmware\'s sizes');
    await ctx.close();
  } finally {
    await browser.close();
  }
}

(async function () {
  for (const name of ENGINES) {
    try {
      await runIn(name);
    } catch (e) {
      failed++;
      console.error('  ✗ ' + name + ': ' + (e && e.message || e));
    }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed > 0 ? 1 : 0);
})();
