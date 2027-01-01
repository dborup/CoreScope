#!/usr/bin/env node
/* E2E: the admin console on its own origin (docs/specs/gateway-downlink.md
 * §10, D2c), against the REAL server binary started here with
 * gateway.adminConsole on its own host name under the main app's:
 * the main app on main.localhost, the console on admin.main.localhost, which
 * Chromium resolves to loopback. Node's own requests go to 127.0.0.1 with the
 * Host header. Nothing is routed or mocked, except one check that serves the
 * console's files under another origin.
 *
 * Checks:
 *   1. the console listener's headers (CSP with Trusted Types, COOP, no-store,
 *      ...) on the page, a script and a 404; another Host is refused (421);
 *      no /.well-known/webauthn; the main listener does not serve the
 *      console's files;
 *   2. in Chromium: the page starts (ready, mark shown), the mark is the same
 *      after a reload, an HTML sink throws under Trusted Types, and the CSP
 *      reports no violation in normal use;
 *   3. the key store on IndexedDB: keys worked out in Chromium from
 *      fixed PRF bytes match vectors computed apart (pyca/cryptography), the
 *      same key after a reload, non-extractable node keys, nothing secret in
 *      IndexedDB; then the admin passkey in Chromium's virtual authenticator
 *      (CDP WebAuthn, with PRF): discoverable, on the console's host name,
 *      and the same key from a new tap after a reload;
 *   4. the node keys from WebCrypto's X25519 deriveKey interoperate with the
 *      firmware's split: a packet sealed in the browser opens in Node with the
 *      secret computed the firmware way, and the other way round;
 *   5. Web Locks across two tabs: 20 concurrent timestamps, no repeat;
 *   6. pagehide locks every unlocked handle;
 *   7. the same files served under another origin refuse to start;
 *   8. the sign-in by hand-over: a page signed in to the
 *      main app submits the node page's form and the server redirects the
 *      tab into the console, while a script's fetch and a frame get 403
 *      (the refusal page never shows in a frame); under Referrer-Policy:
 *      no-referrer the button sends Origin: null and gets a 403 page that
 *      names that policy (decision A in contract v5);
 *      the console takes the token out of the address, exchanges it and
 *      shows the companion's key prefix; no cookie is shared; the link works once; a reload stays
 *      signed in; MeshView's data comes through the console's listener
 *      and its view kit, and the chosen node's overview
 *      opens with the node's data as text and a link to MeshView;
 *      the top bar links back to the chosen node in MeshView, the
 *      account line has a phone's short words, and the status line is empty;
 *      the console's WebSocket needs the console session; signing
 *      out of the console ends it there and leaves the main session alone;
 *   9. screenshots at 375x560 light and dark and 1280x800 (to SHOTS_DIR);
 *  10. the access check: the observers, the gateway and the live
 *      feed played by Playwright with a simulated repeater
 *      (tests/fake-repeater.js) holding the node's key; explaining and
 *      reporting the list go to the real server. A guest answer, then the
 *      owner's setperm and an enrolment the ingestor stores, then a new
 *      unknown admin that the next check marks. Then commands: a
 *      refused one never sent, a reply, no reply, and the same command sent
 *      again by hand with a PATH first; a neighbors reply as rows named
 *      from MeshView in one read. Then removals: the
 *      owner's companion warned about and cancelled, the unknown admin
 *      removed by its prefix (a TXT_MSG, a REQ, and the new list the
 *      ingestor stores), this browser's own key requested for removal (the
 *      key screen's command turns to 0, nothing on air); locking the keys
 *      clears the box and keeps the request. The keys come from an admin
 *      passkey made and unlocked by taps, in a virtual authenticator.
 *  11. a passkey store with no PRF result (a virtual authenticator without
 *      PRF, as Bitwarden's passkeys): the line above "Make an admin passkey"
 *      on screen with the button, and the refusal of make and of unlock
 *      wholly on screen after the tap, at 375x560, 360x640 and 1280x800.
 *
 * The ingestor runs first, on a fake broker, because it migrates the fixture's
 * schema; the server then only reads. The test companion's account is seeded
 * (tests/e2e-account-signin.js) and signs in through the real signature API.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_INGESTOR_BIN, FIXTURE_DB, PUBLIC_DIR, CONSOLE_DIR,
 * CHROMIUM_PATH, CHROMIUM_REQUIRE=1, SHOTS_DIR (optional).
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { COMPANION_SIGNIN, seedAccount, signInSigned } = require('./tests/e2e-account-signin');
const MC = require('./public/mesh-crypto.js');
const MR = require('./public/mesh-remote.js');
const { createFakeRepeater } = require('./tests/fake-repeater.js');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const CONSOLE_DIR = path.resolve(process.env.CONSOLE_DIR || path.join(ROOT, 'admin-console'));
const SHOTS_DIR = process.env.SHOTS_DIR || '';
const NAME = 'test-admin-console-e2e.js';
// Fixed PRF bytes 00..1f, and the admin key they give for the node with
// seed a1 x 32 (test-admin-console-keystore.js, vectors from pyca/cryptography).
const PRF_HEX = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const KEY_FOR_PRF = 'f52795e8b3d49bcbdc296817e0eec2ed79fe157a37e1c5f3c597d8f4dc218247';
const API_KEY = 'e2e-admin-console-admin-key-0123456789';
const mc = MC.createMeshCrypto(MC.webCryptoProvider(globalThis.crypto));

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

// blockShot: a screenshot of the node page's remote-access block. The page
// draws the block again after a resize or a hash change, so a shot can
// catch the element it just replaced ("not attached to the DOM"); the
// block is then found again and shot once more.
async function blockShot(page, name) {
  const take = () => page.locator('#node-remote').screenshot({ path: path.join(SHOTS_DIR, name) });
  try {
    await take();
  } catch (e) {
    if (!/not attached to the DOM/.test(String(e && e.message))) throw e;
    console.log('    (' + name + ': the block was drawn again during the shot; taken once more)');
    await page.locator('#node-remote').waitFor({ state: 'visible' });
    await take();
  }
}

// pageApi(page)(method, path, body): a same-origin fetch of /api + path in
// page, as the page's own scripts make it; { status, body }.
function pageApi(page) {
  return (method, p, body) => page.evaluate(async ([m, u, b]) => {
    const opts = { method: m, credentials: 'same-origin', headers: {} };
    if (b !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(b); }
    const r = await fetch('/api' + u, opts);
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, p, body]);
}

// A virtual authenticator for one tab (CDP WebAuthn): a platform one with
// user verification, resident keys and PRF, answering at once. { prf:
// false } plays a store that gives no PRF result, as Bitwarden's passkeys.
async function addAuthenticator(page, o) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true, hasPrf: !(o && o.prf === false) } });
  return {
    credentials: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials,
    // A passkey the owner lost: gone from the authenticator.
    remove: (credentialId) => cdp.send('WebAuthn.removeCredential', { authenticatorId, credentialId }),
    // A passkey already kept in this store for the site (rpId).
    add: (rpId) => cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
      credentialId: crypto.randomBytes(16).toString('base64'), isResidentCredential: true, rpId,
      privateKey: crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
        .export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      userHandle: Buffer.from('e2e-no-prf').toString('base64'), signCount: 0 } }),
  };
}

function rawGet(port, pathName, host, extra) {
  return new Promise((resolve, reject) => {
    const headers = Object.assign({}, extra, { Host: host });
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  for (const f of [SERVER_BIN, INGESTOR_BIN, FIXTURE_DB]) {
    if (!fs.existsSync(f)) { console.error(NAME + ': FAIL — missing ' + f); process.exit(1); }
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(NAME + ': FAIL — Chromium unavailable: ' + err.message); process.exit(1); }
    console.log(NAME + ': SKIP (Chromium unavailable)');
    process.exit(0);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-admin-console-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(14120);
  const cport = await portFrom(port + 1);
  const base = 'http://main.localhost:' + port;
  const origin = 'http://admin.main.localhost:' + cport;
  const chost = 'admin.main.localhost:' + cport;
  // The node page's form posts here, as a top-level navigation.
  const HANDOVER = base + '/api/account/console-handover';
  const baseIp = 'http://127.0.0.1:' + port; // for Node's own requests
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  // Accounts with the signature sign-in, which needs the public base (#1172).
  const acc = { apiKey: API_KEY, accounts: { enabled: true, companionSignIn: COMPANION_SIGNIN }, branding: { publicBaseUrl: base } };
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(Object.assign({
    // The console's two times, not their defaults.
    gateway: { enabled: true, adminIdleMinutes: 2, removeWaitSeconds: 5, adminConsole: { listen: '127.0.0.1:' + cport, origin } },
  }, acc)));
  // A test companion: an ed25519 key pair; the public key is its node key.
  const kp = crypto.generateKeyPairSync('ed25519');
  const owner = { pk: Buffer.from(kp.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'), privateKey: kp.privateKey };
  const wantCSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ws://" + chost +
    "; img-src 'self'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
    "require-trusted-types-for 'script'; trusted-types 'none'";

  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, acc)));

  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription (schema migrated)', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    const sql = (q) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, q], { encoding: 'utf8' }).trim();
    const ownerAid = seedAccount(sql, owner.pk);
    // Two repeaters with a verified link, one self-reported (not
    // listed), and a key another browser of the account reported.
    const hill = MC.toHex((await mc.identityFromSeed(MC.fromHex('a1'.repeat(32)))).pubKey);
    const valley = 'b2'.repeat(32), selfOnly = 'b3'.repeat(32), otherKey = 'c3'.repeat(32);
    const t0 = Date.now() - 60000;
    for (const [pk, name] of [[hill, 'E2E Hilltop'], [valley, 'E2E Valley'], [selfOnly, 'E2E Self']]) {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${pk}', '${name}', 'repeater', datetime('now'), datetime('now'), 1)`);
    }
    sql(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, proof_hash, created_at) VALUES
      ('${'e1'.repeat(16)}', '${ownerAid}', '${hill}', 'verified', 'manual', 'active', 'ab12cd34ef567890', ${t0}),
      ('${'e2'.repeat(16)}', '${ownerAid}', '${valley}', 'verified', 'manual', 'active', 'ab12cd34ef567890', ${t0 + 1}),
      ('${'e3'.repeat(16)}', '${ownerAid}', '${selfOnly}', 'self_reported', 'admin_login', 'active', NULL, ${t0 + 2})`);
    sql(`INSERT INTO account_admin_keys (account_id, pubkey, admin_key, status, first_at, reported_at, request_id) VALUES
      ('${ownerAid}', '${hill}', '${otherKey}', 'enrolled', ${t0}, ${t0}, '${'f1'.repeat(16)}')`);
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR,
      '-console', CONSOLE_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(baseIp + '/api/healthz')).ok;
    }, 60000);
    await waitFor('the console listener', async () => (await rawGet(cport, '/', chost)).status === 200, 20000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(baseIp + '/api/account/config')).json()).available, 30000);
    console.log(`\n=== ${NAME}: main ${base}, console ${origin} ===\n`);

    await step('the console listener sends its strict headers on every answer and refuses another Host; the main listener refuses the console\'s name', async () => {
      for (const p of ['/', '/keystore.js', '/app.js']) {
        const r = await rawGet(cport, p, chost);
        assert.strictEqual(r.status, p === '/app.js' ? 404 : 200, p);
        assert.strictEqual(r.headers['content-security-policy'], wantCSP, p + ' CSP');
        assert.strictEqual(r.headers['cross-origin-opener-policy'], 'same-origin', p);
        assert.strictEqual(r.headers['cache-control'], 'no-store', p);
        assert.strictEqual(r.headers['x-frame-options'], 'DENY', p);
        assert.strictEqual(r.headers['strict-transport-security'], undefined, p + ': no HSTS on http');
      }
      const page = await rawGet(cport, '/', chost);
      assert.ok(page.body.includes('content="' + origin + '"'), 'the origin is filled in');
      // Related origins (WebAuthn): a list here could let the main app use
      // the console's passkeys.
      assert.strictEqual((await rawGet(cport, '/.well-known/webauthn', chost)).status, 404, 'no /.well-known/webauthn');
      for (const host of ['127.0.0.1:' + cport, 'localhost:' + cport, 'main.localhost:' + cport, 'admin.main.localhost:' + port]) {
        const r = await rawGet(cport, '/', host);
        assert.strictEqual(r.status, 421, 'Host ' + host);
        assert.ok(!r.body.includes('keystore.js'), 'Host ' + host + ' got the page');
      }
      // The main listener refuses the console's name too: a proxy that
      // sends it there must not run the main app on the console's origin.
      for (const host of [chost, 'admin.main.localhost', 'admin.main.localhost:' + port]) {
        const r = await rawGet(port, '/', host);
        assert.strictEqual(r.status, 421, 'main listener, Host ' + host);
        assert.ok(!r.body.includes('app.js'), 'main listener, Host ' + host + ' got the main app');
      }
      const main = await (await fetch(baseIp + '/keystore.js')).text();
      assert.ok(!main.includes('MVKeyStore'), 'the main listener served keystore.js');
      const mainConsole = await (await fetch(baseIp + '/console.js')).text();
      assert.ok(!mainConsole.includes('originAllowed'), 'the main listener served console.js');
    });

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const cspErrors = [];
    const pageErrors = [];
    // A signed-out console asks /api/console/me, and a refused hand-over
    // gets a 401 from /api/console/session; the hand-over step's script and
    // frame get a 403 from the main app's hand-over. Chromium logs those as
    // errors.
    // Refusals a step asks for on purpose through the data door:
    // its URL and the status the browser logs for it.
    const doorRefusals = new Map();
    // The hand-over step's form sent into a frame gets the refusal page,
    // which may not be framed (frame-ancestors 'none', decision A):
    // Chromium logs the blocked frame, and the 403 from the error page it
    // shows instead. Taken only while that step's frame loads.
    const framedRefusal = { on: false, seen: [] };
    const framedMessage = (m) => m.text().startsWith("Framing '" + base + "/' violates the following Content Security Policy directive: \"frame-ancestors 'none'\"") ||
      (/status of 403/.test(m.text()) && (m.location() || {}).url === 'chrome-error://chromewebdata/');
    const expectedRefusal = (m) => {
      const url = (m.location() || {}).url;
      if (framedRefusal.on && framedMessage(m)) {
        framedRefusal.seen.push(m.text());
        return true;
      }
      return (/status of 401/.test(m.text()) && [origin + '/api/console/me', origin + '/api/console/session'].includes(url)) ||
        (/status of 403/.test(m.text()) && url === HANDOVER) ||
        (doorRefusals.has(url) && m.text().includes('status of ' + doorRefusals.get(url)));
    };
    const watch = (page) => {
      // A failed load's text has no address, so its URL is added: a
      // failure then names the resource.
      page.on('console', (m) => {
        if (m.type() !== 'error' || expectedRefusal(m)) return;
        const t = m.text();
        cspErrors.push(/^Failed to load resource/.test(t) ? t + ' (' + ((m.location() || {}).url || '') + ')' : t);
      });
      page.on('pageerror', (e) => pageErrors.push(e.message));
      page.setDefaultTimeout(30000);
    };
    const page = await ctx.newPage();
    watch(page);
    const ready = async (p) => {
      await p.waitForFunction(() => document.getElementById('console').getAttribute('data-state') !== 'starting');
      return p.evaluate(() => document.getElementById('console').getAttribute('data-state'));
    };
    // The node page's form as a browser sends it: a page of the
    // main app submits it, and the server redirects the tab into the
    // console. Returns the console address the tab was sent to, token and
    // all, from the 303, which no script on the page can read.
    const submitHandover = async (tab, node) => {
      if (!tab.url().startsWith(base + '/')) await tab.goto(base + '/api/account/config');
      let sentTo = '';
      const seen = (r) => { if (r.url() === HANDOVER && r.status() === 303) sentTo = r.headers().location || ''; };
      tab.on('response', seen);
      await tab.evaluate(({ u, n }) => {
        const f = document.createElement('form');
        f.id = 'e2e-handover';
        f.method = 'post';
        f.action = u;
        const i = document.createElement('input');
        i.type = 'hidden';
        i.name = 'node';
        i.value = n;
        const b = document.createElement('button');
        b.type = 'submit';
        b.textContent = 'Open the admin console';
        f.append(i, b);
        document.body.append(f);
      }, { u: HANDOVER, n: node });
      await Promise.all([tab.waitForURL((u) => u.origin === origin), tab.locator('#e2e-handover button').click()]);
      tab.off('response', seen);
      return sentTo;
    };
    // The main app fades a page in: shots of it wait until it is fully shown.
    const shown = (p) => p.waitForFunction(() => Array.from(document.querySelectorAll('main')).every((m) => getComputedStyle(m).opacity === '1'));

    let markText;
    await step('Chromium: the page starts, shows its mark, and keeps the same mark after a reload', async () => {
      await page.goto(origin + '/');
      assert.strictEqual(await ready(page), 'ready');
      markText = await page.locator('[data-testid="console-mark"]').textContent();
      assert.match(markText, /^Your console mark: [a-z]+ [a-z]+$/);
      const colour = await page.locator('[data-testid="console-mark"]').getAttribute('data-colour');
      assert.ok(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'].includes(colour));
      await page.reload();
      assert.strictEqual(await ready(page), 'ready');
      assert.strictEqual(await page.locator('[data-testid="console-mark"]').textContent(), markText);
      assert.strictEqual(await page.locator('[data-testid="console-mark"]').getAttribute('data-colour'), colour);
      // The admin passkey loads under the console's CSP, and finds
      // WebAuthn usable on the console's own host name.
      assert.strictEqual(await page.evaluate(() => window.MVConsole.passkey.unavailable()), null, 'WebAuthn on the console\'s host name');
    });

    await step('Trusted Types: an HTML sink or script text throws; no CSP violation in normal use', async () => {
      const r = await page.evaluate(() => {
        const out = {};
        try { document.body.innerHTML = '<b>x</b>'; out.inner = 'no throw'; } catch (e) { out.inner = e.name; }
        try { const s = document.createElement('script'); s.textContent = 'window.__x = 1'; document.body.append(s); out.script = window.__x ? 'ran' : 'did not run'; } catch (e) { out.script = e.name; }
        try { document.body.insertAdjacentHTML('beforeend', '<i>y</i>'); out.adj = 'no throw'; } catch (e) { out.adj = e.name; }
        return out;
      });
      assert.strictEqual(r.inner, 'TypeError');
      assert.strictEqual(r.adj, 'TypeError');
      assert.ok(r.script === 'TypeError' || r.script === 'did not run', 'script text: ' + r.script);
      const normal = cspErrors.filter((t) => !/TrustedHTML|TrustedScript|trusted-types|Trusted Type/i.test(t));
      assert.deepStrictEqual(normal, [], 'console errors in normal use');
      cspErrors.length = 0;
    });

    const node = await mc.identityFromSeed(MC.fromHex('a1'.repeat(32)));
    const nodeHex = MC.toHex(node.pubKey);
    let consolePub;

    // Records in the console's IndexedDB, as the page reads them.
    const records = (p) => p.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('mv-admin-console');
      req.onsuccess = () => {
        const all = req.result.transaction('records', 'readonly').objectStore('records').getAll();
        all.onsuccess = () => resolve(all.result);
        all.onerror = () => reject(all.error);
      };
      req.onerror = () => reject(req.error);
    }));

    await step('the key store in Chromium: keys worked out from PRF bytes match the vectors, again after a reload; nothing secret stored', async () => {
      const made = await page.evaluate(async ({ prfHex, nodeHex }) => {
        const prf = MeshCrypto.fromHex(prfHex);
        const h = await window.MVConsole.keys.unlock('acct-e2e', prf);
        const k = await h.ensureKey(nodeHex);
        return { k, wiped: prf.every((b) => b === 0) };
      }, { prfHex: PRF_HEX, nodeHex });
      consolePub = made.k.pubKey;
      assert.strictEqual(consolePub, KEY_FOR_PRF, 'Chromium\'s HKDF and Ed25519 give the independent vector');
      assert.strictEqual(made.k.status, 'pending');
      assert.strictEqual(made.k.created, true);
      assert.strictEqual(made.wiped, true, 'the PRF bytes are wiped');
      await page.reload();
      assert.strictEqual(await ready(page), 'ready');
      const again = await page.evaluate(async ({ prfHex, nodeHex }) => {
        const h = await window.MVConsole.keys.unlock('acct-e2e', MeshCrypto.fromHex(prfHex));
        const k = await h.ensureKey(nodeHex);
        const cipher = await h.nodeCipher(nodeHex);
        // Nothing the page can reach from the handle or the cipher is a key.
        const seen = new Set(), keysFound = [];
        (function walk(v, at) {
          if (v === null || (typeof v !== 'object' && typeof v !== 'function') || seen.has(v)) return;
          seen.add(v);
          if (v instanceof CryptoKey) { keysFound.push(at); return; }
          for (const name of Reflect.ownKeys(v)) {
            const d = Object.getOwnPropertyDescriptor(v, name);
            if (d && 'value' in d) walk(d.value, at + '.' + String(name));
          }
        })({ h, cipher, store: window.MVConsole }, '');
        return { k, fields: Object.keys(cipher).sort(), held: h.heldKeys(), keysFound };
      }, { prfHex: PRF_HEX, nodeHex });
      assert.strictEqual(again.k.pubKey, consolePub, 'the same key after a reload');
      assert.strictEqual(again.k.created, false);
      assert.deepStrictEqual(again.fields, ['encryptThenMac', 'macThenDecrypt', 'pubKey']);
      assert.strictEqual(again.held, 1, 'the derived keys are held inside the handle');
      assert.deepStrictEqual(again.keysFound, [], 'no CryptoKey reachable from the page');
      const recs = await records(page);
      const rec = recs.find((r) => r.kind === 'node');
      assert.deepStrictEqual(Object.keys(rec).sort(), ['checks', 'created', 'id', 'kind', 'last', 'nodePub', 'pubKey', 'status', 'v']);
      assert.deepStrictEqual([rec.nodePub, rec.pubKey, rec.last, rec.status], [nodeHex, consolePub, 0, 'pending']);
      assert.deepStrictEqual(recs.map((r) => r.kind).sort(), ['mark', 'node'], 'a mark and one node record, nothing else');
      const text = JSON.stringify(recs);
      assert.ok(!text.includes(PRF_HEX), 'no PRF bytes in IndexedDB');
      assert.ok(!/"(wrapped|reserve|passkey|salt|iterations|seed|prv)/.test(text), 'no key material of any kind');
    });

    await step("WebCrypto's X25519 deriveKey matches the firmware split, both ways", async () => {
      const plain = MC.utf8('ab|ver');
      const sealedHex = await page.evaluate(async ({ prfHex, nodeHex, plainHex }) => {
        const h = await window.MVConsole.keys.unlock('acct-e2e', MeshCrypto.fromHex(prfHex));
        const cipher = await h.nodeCipher(nodeHex);
        return MeshCrypto.toHex(await cipher.encryptThenMac(null, MeshCrypto.fromHex(plainHex)));
      }, { prfHex: PRF_HEX, nodeHex, plainHex: MC.toHex(plain) });
      const secret = await mc.sharedSecret(node, MC.fromHex(consolePub));
      assert.strictEqual(MC.toHex(await mc.macThenDecrypt(secret, MC.fromHex(sealedHex))), MC.toHex(MC.zeroPad(plain)),
        'the node opens what the browser sealed');
      const reply = await mc.encryptThenMac(secret, MC.utf8('ab|v1.19.0'));
      const opened = await page.evaluate(async ({ prfHex, nodeHex, replyHex }) => {
        const h = await window.MVConsole.keys.unlock('acct-e2e', MeshCrypto.fromHex(prfHex));
        const cipher = await h.nodeCipher(nodeHex);
        const o = await cipher.macThenDecrypt(null, MeshCrypto.fromHex(replyHex));
        return o && new TextDecoder().decode(o).replace(/\0+$/, '');
      }, { prfHex: PRF_HEX, nodeHex, replyHex: MC.toHex(reply) });
      assert.strictEqual(opened, 'ab|v1.19.0', 'the browser opens what the node sealed');
    });

    await step('the admin passkey in a virtual authenticator: discoverable, on the console\'s host name, the same key from a new tap', async () => {
      const auth = await addAuthenticator(page);
      const made = await page.evaluate(async ({ nodeHex }) => {
        const r = await window.MVConsole.passkey.register('E2E');
        const prf = r.prf;
        const h = await window.MVConsole.keys.unlock('acct-e2e', prf);
        return { key: (await h.ensureKey(nodeHex)).pubKey, wiped: prf.every((b) => b === 0) };
      }, { nodeHex });
      assert.match(made.key, /^[0-9a-f]{64}$/);
      assert.notStrictEqual(made.key, consolePub, 'another PRF, another key');
      assert.strictEqual(made.wiped, true);
      const creds = await auth.credentials();
      assert.strictEqual(creds.length, 1);
      assert.strictEqual(creds[0].rpId, new URL(origin).hostname, 'the console\'s own host name');
      assert.strictEqual(creds[0].isResidentCredential, true, 'discoverable');
      assert.strictEqual(creds[0].userName, 'MeshView admin console \u00b7 E2E');
      await page.reload();
      assert.strictEqual(await ready(page), 'ready');
      const tapped = await page.evaluate(async ({ nodeHex }) => {
        const h = await window.MVConsole.keys.unlock('acct-e2e', await window.MVConsole.passkey.unlock());
        return (await h.ensureKey(nodeHex)).pubKey;
      }, { nodeHex });
      assert.strictEqual(tapped, made.key, 'the same passkey, the same key, with nothing stored to name it');
    });

    await step('Web Locks across two tabs: 20 concurrent timestamps, none repeated', async () => {
      const page2 = await ctx.newPage();
      watch(page2);
      await page2.goto(origin + '/');
      assert.strictEqual(await ready(page2), 'ready');
      const run = (p) => p.evaluate(async ({ prfHex, nodeHex }) => {
        const h = await window.MVConsole.keys.unlock('acct-e2e', MeshCrypto.fromHex(prfHex));
        return Promise.all(Array.from({ length: 10 }, () => h.nextTimestamp(nodeHex, 1800000000)));
      }, { prfHex: PRF_HEX, nodeHex });
      const [a, b] = await Promise.all([run(page), run(page2)]);
      const all = a.concat(b).sort((x, y) => x - y);
      assert.deepStrictEqual(all, Array.from({ length: 20 }, (_, i) => 1800000000 + i));
      await page2.close();
    });

    await step('pagehide locks every unlocked handle, drops its keys and stops its ciphers', async () => {
      await page.evaluate((n) => { window.__nodeHex = n; }, nodeHex);
      const r = await page.evaluate(async ({ prfHex }) => {
        const h1 = await window.MVConsole.keys.unlock('acct-e2e', MeshCrypto.fromHex(prfHex));
        const h2 = await window.MVConsole.keys.unlock('acct-e2e', MeshCrypto.fromHex(prfHex));
        const cipher = await h1.nodeCipher(window.__nodeHex);
        const heldBefore = h1.heldKeys();
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        let after, sealed;
        try { await h1.nodeCipher(window.__nodeHex); after = 'usable'; } catch (e) { after = e.code; }
        try { await cipher.encryptThenMac(null, new Uint8Array(4)); sealed = 'sealed'; } catch (e) { sealed = e.code; }
        return { heldBefore, held: h1.heldKeys(), l1: h1.isLocked(), l2: h2.isLocked(), after, sealed };
      }, { prfHex: PRF_HEX });
      assert.deepStrictEqual(r, { heldBefore: 1, held: 0, l1: true, l2: true, after: 'locked', sealed: 'locked' });
    });

    await step('the same files under another origin refuse to start', async () => {
      const ctx2 = await browser.newContext();
      const copy = await ctx2.newPage();
      await copy.route('http://console-copy.test/**', async (route) => {
        const u = new URL(route.request().url());
        const r = await rawGet(cport, u.pathname === '/' ? '/' : u.pathname, chost);
        await route.fulfill({ status: r.status, headers: { 'content-type': r.headers['content-type'] || 'text/plain' }, body: r.body });
      });
      await copy.goto('http://console-copy.test/');
      assert.strictEqual(await ready(copy), 'refused');
      assert.strictEqual(await copy.evaluate(() => typeof window.MVConsole), 'undefined');
      assert.match(await copy.locator('[data-testid="console-status"]').textContent(), /only runs at its own address/);
      await ctx2.close();
    });

    await step('hand-over: the node page\'s form signs the console in once, by a redirect no script sees; no cookie is shared', async () => {
      const hctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const main = await hctx.newPage();
      watch(main);
      await main.goto(base + '/api/account/config');
      const mainApi = pageApi(main);
      await signInSigned(mainApi, owner);
      assert.strictEqual((await mainApi('GET', '/account')).status, 200, 'signed in to the main app');

      // A script on the main app's page gets no token: its fetch, following
      // redirects or not, and a form sent into a frame are refused (403).
      const answers = [];
      main.on('response', (r) => { if (r.url() === HANDOVER) answers.push(r.status()); });
      const scripted = await main.evaluate(async ({ u, n }) => {
        const out = [];
        for (const redirect of ['follow', 'manual']) {
          const r = await fetch(u, { method: 'POST', body: new URLSearchParams({ node: n }), redirect });
          out.push([r.status, r.type, r.headers.get('location')]);
        }
        return out;
      }, { u: HANDOVER, n: hill });
      assert.deepStrictEqual(scripted, [[403, 'basic', null], [403, 'basic', null]], 'a script\'s fetch');
      framedRefusal.on = true;
      await main.evaluate(({ u, n }) => new Promise((resolve) => {
        const fr = document.createElement('iframe');
        fr.name = 'e2e-frame';
        document.body.append(fr);
        fr.onload = () => { try { if (fr.contentWindow.location.href === 'about:blank') return; } catch (e) { /* an error page */ } resolve(); };
        const f = document.createElement('form');
        f.method = 'post';
        f.action = u;
        f.target = 'e2e-frame';
        const i = document.createElement('input');
        i.type = 'hidden';
        i.name = 'node';
        i.value = n;
        f.append(i);
        document.body.append(f);
        f.submit();
      }), { u: HANDOVER, n: hill });
      await waitFor('the frame\'s answer', () => answers.length === 3, 5000);
      assert.deepStrictEqual(answers, [403, 403, 403], 'no redirect for a fetch or a frame');
      await waitFor('the framed refusal page blocked', () => framedRefusal.seen.length === 2, 5000);
      framedRefusal.on = false;
      assert.deepStrictEqual(framedRefusal.seen.map((t) => /frame-ancestors 'none'/.test(t) ? 'blocked' : 'error page').sort(), ['blocked', 'error page'],
        'the refusal page is not shown in a frame');
      // The console's relying party is its own host name, which a page of
      // the main app cannot ask for.
      assert.strictEqual(await main.evaluate(async (rpId) => {
        try {
          await navigator.credentials.get({ publicKey: { rpId, challenge: crypto.getRandomValues(new Uint8Array(32)) } });
          return 'got a credential';
        } catch (e) { return e.name; }
      }, new URL(origin).hostname), 'SecurityError', 'the main app cannot use the console\'s passkeys');

      // The form as the node page sends it, from a page of the main app.
      const con = await hctx.newPage();
      watch(con);
      const sentTo = await submitHandover(con, hill);
      assert.match(sentTo, new RegExp('^' + origin.replace(/[.]/g, '\\.') + '/#handover=[A-Za-z0-9_.-]+&node=' + hill + '$'), 'the 303 into the console');
      assert.strictEqual(await ready(con), 'ready');
      assert.strictEqual(await con.getAttribute('#console', 'data-session'), 'signed-in');
      assert.strictEqual(await con.evaluate(() => location.href), origin + '/', 'the token left the address');
      // The tab's history: the main app's page the form was sent from, then
      // the console without the token; no entry holds the token.
      await con.goBack();
      assert.strictEqual(con.url(), base + '/api/account/config', 'back goes to the main app\'s page');
      await con.goForward();
      assert.strictEqual(con.url(), origin + '/', 'forward comes back without the token');
      assert.strictEqual(await ready(con), 'ready');
      const acct = await con.locator('[data-testid="console-account"] .console-long').textContent();
      assert.strictEqual(acct, 'Signed in as the account of companion ' + owner.pk.slice(0, 8) + '. Check that this is your companion.');
      assert.strictEqual(await con.locator('[data-testid="console-account"] .console-short').textContent(),
        'Companion ' + owner.pk.slice(0, 8) + ': check it is yours.');
      // Signed in, the account line says so; the status line is empty.
      assert.strictEqual(await con.locator('[data-testid="console-status"]').isVisible(), false, 'not "Signed in." twice');
      assert.ok(await con.locator('[data-testid="console-sign-out"]').isVisible(), 'the sign-out button');
      // Playwright's cookies(url) leaves out Secure cookies on http other than
      // localhost, so read the whole jar: two host-only cookies, none for a
      // host name and the names under it.
      const jarOf = async () => hctx.cookies();
      assert.deepStrictEqual((await jarOf()).map((c) => c.name + ' ' + c.domain).sort(),
        ['__Host-mv_console admin.main.localhost', '__Host-mv_session main.localhost'], 'host-only cookies, none shared');
      const cc = (await jarOf()).find((c) => c.name === '__Host-mv_console');
      assert.ok(cc.httpOnly && cc.secure && cc.sameSite === 'Strict', 'the console cookie');
      assert.ok(cc.expires - Date.now() / 1000 <= 8 * 3600 + 5, 'the console session lasts at most sessionHours');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-signed-in.png') });

      // The same link again, in a new tab: refused, nothing signed in by it.
      const again = await hctx.newPage();
      watch(again);
      await again.goto(sentTo);
      assert.strictEqual(await ready(again), 'ready');
      assert.strictEqual(await again.getAttribute('#console', 'data-session'), 'signed-out');
      assert.match(await again.locator('[data-testid="console-status"]').textContent(), /^The sign-in link is used or expired/);
      assert.strictEqual(await again.evaluate(() => location.href), origin + '/');
      await again.close();

      await con.reload();
      assert.strictEqual(await ready(con), 'ready');
      assert.strictEqual(await con.getAttribute('#console', 'data-session'), 'signed-in', 'a reload stays signed in');
      const wsOpens = () => con.evaluate((u) => new Promise((resolve) => {
        const ws = new WebSocket(u);
        ws.onopen = () => { ws.close(); resolve(true); };
        ws.onerror = () => resolve(false);
      }), origin.replace(/^http/, 'ws') + '/ws');
      assert.strictEqual(await wsOpens(), true, 'the WebSocket with a console session');
      // MeshView's data through the console's own listener: a
      // node's JSON from the console page, under its CSP and its cookie; a
      // denied route is not there.
      const viaConsole = (u) => con.evaluate(async (u) => {
        const r = await fetch(u, { cache: 'no-store' });
        return [r.status, r.headers.get('content-type'), r.headers.get('content-security-policy'), await r.text()];
      }, u);
      const [dst, dct, dcsp, dbody] = await viaConsole('/api/nodes/' + hill);
      assert.strictEqual(dst, 200, 'a node through the console: ' + dbody);
      assert.match(dct, /^application\/json/);
      assert.match(dcsp, /^default-src 'none'/, 'the console\'s headers on MeshView\'s data');
      assert.ok(JSON.stringify(JSON.parse(dbody)).includes(hill), 'the node\'s JSON');
      doorRefusals.set(origin + '/api/account', 404);
      assert.strictEqual((await viaConsole('/api/account'))[0], 404, 'an account route is not on the console');
      // The view kit on the console page: its reader through the
      // door, kept for the page; node text set as text, under Trusted Types.
      const kit = await con.evaluate(async (pk) => {
        const D = window.MVData;
        const r = D.createReader({
          api: async (m, p) => { const res = await fetch(p, { method: m, cache: 'no-store' }); return { status: res.status, data: await res.json() }; },
          now: Date.now,
        });
        const a = await r.read('/api/nodes/' + pk);
        const b = await r.read('/api/nodes/' + pk);
        const dl = D.details(document, [['Name', '<img src=x onerror=alert(1)>']]);
        const dd = dl.querySelector('dd');
        return [a.status, a === b, r.size(), dd.textContent, dd.children.length];
      }, hill);
      assert.deepStrictEqual(kit, [200, true, 1, '<img src=x onerror=alert(1)>', 0], 'the reader and a name as text');
      // The chosen node's overview: on its tab, read when
      // the tab is opened, as text, with a link to the node's page in
      // MeshView. After the reload no node is named and two are listed:
      // none until one is chosen.
      const ovw = con.locator('[data-testid="console-overview"]');
      const tabsOf = () => con.evaluate(() => ({
        shown: !document.getElementById('console-tabs').hidden,
        current: (document.querySelector('#console-tabs [aria-selected="true"]') || {}).id || '',
        focus: document.activeElement ? document.activeElement.id : '',
        panels: ['overview', 'terminal', 'settings', 'scopes', 'access'].filter((n) => !document.getElementById('console-panel-' + n).hidden),
      }));
      const nodeReads = [];
      const onNodeRead = (req) => { if (req.url().includes('/api/nodes/' + hill)) nodeReads.push(req.url()); };
      con.on('request', onNodeRead);
      assert.strictEqual(await ovw.isVisible(), false, 'no overview before a node is chosen');
      assert.strictEqual((await tabsOf()).shown, false, 'no tabs before a node is chosen');
      await con.selectOption('[data-testid="console-node"]', hill);
      const chosenAt = Date.now();
      // The node header: when MeshView last heard the node, from one
      // read of the node; the key's status waits for the keys.
      await con.locator('[data-testid="console-node-heard"]').waitFor({ state: 'visible' });
      assert.match(await con.locator('[data-testid="console-node-heard"]').textContent(), /^Heard (just now|\d+ s ago|\d+ min ago|\d+ h ago|\d+ days ago)$/);
      assert.strictEqual(await con.locator('[data-testid="console-node-status"]').isVisible(), false, 'locked: no status mark');
      // The tabs: a node starts on Access, and nothing more is read
      // for the overview until its tab is opened.
      const first = await tabsOf();
      assert.deepStrictEqual([first.shown, first.current, first.panels], [true, 'console-tab-access', ['access']]);
      assert.strictEqual(await ovw.isVisible(), false, 'the overview waits on its tab');
      // Before access: the command tabs say what comes first, with a
      // way to Access; no command line yet.
      await con.locator('[data-testid="console-tab-terminal"]').tap();
      assert.strictEqual(await con.locator('[data-testid="console-wait-terminal"]').textContent(),
        'Commands come after Unlock and Check access, on the Access tab. Open Access');
      assert.deepStrictEqual(await con.evaluate(() => ['console-dock', 'console-cli-terminal'].map((id) => document.getElementById(id).hidden)),
        [true, true], 'no command line and no quick buttons before access');
      await con.locator('[data-testid="console-wait-terminal-go"]').tap();
      const back = await tabsOf();
      assert.deepStrictEqual([back.current, back.focus, back.panels], ['console-tab-access', 'console-tab-access', ['access']]);
      assert.deepStrictEqual(nodeReads.map((u) => new URL(u).pathname), ['/api/nodes/' + hill], 'only the node, for the header mark');
      // MeshView has no clock samples for this node and the gateway's
      // telemetry is off here: both answer 404, as on MeshView's own node
      // page, and the overview shows a dash for them. Taken as expected
      // before the arrow below opens the overview's tab, as its reads
      // start then and their 404s may be logged before the next line.
      doorRefusals.set(origin + '/api/nodes/' + hill + '/clock-skew', 404);
      doorRefusals.set(origin + '/api/gateway/telemetry/' + hill, 404);
      // The keyboard: the arrows move along the row and wrap; Home and End.
      await con.locator('[data-testid="console-tab-access"]').focus();
      await con.keyboard.press('ArrowRight');
      assert.deepStrictEqual([(await tabsOf()).current, (await tabsOf()).focus], ['console-tab-overview', 'console-tab-overview'], 'wraps to the first');
      await con.keyboard.press('End');
      assert.strictEqual((await tabsOf()).current, 'console-tab-access');
      await con.keyboard.press('Home');
      assert.deepStrictEqual((await tabsOf()).panels, ['overview'], 'the overview\'s tab, by the keyboard');
      await con.waitForFunction(() => document.querySelector('[data-testid="console-overview-body"] dl') !== null);
      con.off('request', onNodeRead);
      assert.ok(nodeReads.length > 1, 'read once its tab opened');
      // The reader keeps the header's read of the node for 30 s: within
      // that, the overview reads it from there (no new request).
      if (Date.now() - chosenAt < 25000) {
        assert.strictEqual(nodeReads.filter((u) => new URL(u).pathname === '/api/nodes/' + hill).length, 1, 'the node read once');
      }
      assert.strictEqual(await ovw.isVisible(), true);
      const ov = await con.evaluate(() => {
        const rows = {};
        document.querySelectorAll('[data-testid="console-overview-body"] dt').forEach((dt) => { rows[dt.textContent] = dt.nextElementSibling.textContent; });
        const a = document.querySelector('[data-testid="console-overview-link"] a');
        const heads = [...document.querySelectorAll('[data-testid="console-overview-body"] h3')].map((h) => h.textContent);
        const last = document.querySelector('[data-testid="console-overview-body"] h3:last-of-type');
        const packets = last && last.nextElementSibling ? last.nextElementSibling.textContent : null;
        return { rows, href: a && a.getAttribute('href'), rel: a && a.rel, target: a && a.target, heads, packets,
          read: document.querySelector('[data-testid="console-overview-read"]').textContent,
          status: document.querySelector('[data-testid="console-overview-status"]').hidden,
          sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth };
      });
      assert.deepStrictEqual([ov.rows.Name, ov.rows.Role, ov.rows['Public key'], ov.rows.Clock, ov.rows.Firmware],
        ['E2E Hilltop', 'Repeater', hill, '—', '—'], JSON.stringify(ov.rows));
      assert.deepStrictEqual([ov.href, ov.rel, ov.target], [base + '/#/nodes/' + hill, 'noopener noreferrer', '_blank']);
      assert.deepStrictEqual(ov.heads, ['Neighbours MeshView knows', 'Observers that hear it directly', 'Recent packets']);
      // MeshView's health answer through the door; this node was
      // only put in the nodes table, so it has no packets.
      assert.strictEqual(ov.packets, 'None in MeshView\'s data yet.');
      // What MeshView saw relayed, in its window; and when this was read.
      assert.strictEqual(ov.rows.Relayed, 'no relayed packets seen in 24 h');
      assert.match(ov.read, /^Read at \d\d:\d\d:\d\d\.$/);
      assert.deepStrictEqual([ov.status, ov.sideways], [true, false], 'no error, and nothing scrolls sideways at 375');
      // The top bar: the way back to the chosen node in MeshView, in
      // this tab with no referrer, the mark beside it.
      const top = await con.evaluate(() => {
        const a = document.querySelector('[data-testid="console-back"] a');
        return { back: a && [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.rel],
          mark: document.querySelector('.console-top [data-testid="console-mark"]') !== null };
      });
      assert.deepStrictEqual(top, { back: ['\u2190 E2E Hilltop in MeshView', base + '/#/nodes/' + hill, null, 'noreferrer'], mark: true });
      if (SHOTS_DIR) {
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-overview-375x560-light.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'dark' });
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-overview-375x560-dark.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'light' });
        await con.setViewportSize({ width: 1280, height: 800 });
        await ovw.scrollIntoViewIfNeeded();
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-overview-1280x800-light.png') });
        await con.setViewportSize({ width: 375, height: 560 });
      }
      // The card with rows, drawn in the browser: MeshView's
      // health answer for the node is played here, as this node has no
      // packets; Refresh reads it anew.
      const pktHash = (i) => 'e2e0' + String(i).padStart(12, '0');
      await con.route(origin + '/api/nodes/' + hill + '/health', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ stats: { totalPackets: 412 }, recentPackets: Array.from({ length: 12 }, (_, i) => ({
          hash: pktHash(i), timestamp: new Date(Date.now() - (i + 1) * 60000 - 5000).toISOString(), payload_type: i % 2 ? 2 : 4, route_type: 1,
          observer_id: 'ab'.repeat(32), observer_name: i === 0 ? 'E2E <img src=x onerror=alert(1)>' : 'E2E Observer', observation_count: 3,
          snr: 7.25, path_json: '["aa","bb"]' })) }) }));
      await con.locator('[data-testid="console-overview-refresh"]').tap();
      await con.waitForFunction(() => document.querySelectorAll('[data-testid="console-overview-body"] h3:last-of-type ~ div tbody tr').length > 0);
      const pk = await con.evaluate(() => {
        const body = document.querySelector('[data-testid="console-overview-body"]');
        const rows = [...body.querySelectorAll('h3:last-of-type ~ div tbody tr')];
        const a = rows[0].querySelector('a');
        return { note: body.querySelector('h3:last-of-type').nextElementSibling.textContent, rows: rows.length,
          first: [...rows[0].children].map((c) => c.textContent), href: a && a.getAttribute('href'), rel: a && a.rel, target: a && a.target,
          imgs: body.querySelectorAll('img').length, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          fits: (() => { const box = body.querySelector('h3:last-of-type ~ div'); return box.scrollWidth <= box.clientWidth; })(),
          // The type and the time each stand on one line.
          whole: rows.every((r) => {
            const g = document.createRange();
            g.selectNodeContents(r.children[1].firstChild);
            return r.children[0].querySelector('a').getClientRects().length === 1 && g.getClientRects().length === 1;
          }) };
      });
      assert.deepStrictEqual(pk, { note: 'The 10 newest of 412 packets MeshView has for this node.', rows: 10,
        first: ['ADVERT', '1 min ago', 'E2E <img src=x onerror=alert(1)> (heard 3 times)', '7.3 dB', '2'],
        href: base + '/#/packets/' + pktHash(0), rel: 'noopener noreferrer', target: '_blank', imgs: 0, sideways: false, fits: true, whole: true });
      if (SHOTS_DIR) {
        const card = con.locator('[data-testid="console-overview-body"] h3:last-of-type');
        await card.scrollIntoViewIfNeeded();
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-packets-375x560-light.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'dark' });
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-packets-375x560-dark.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'light' });
        await con.setViewportSize({ width: 1280, height: 800 });
        await card.scrollIntoViewIfNeeded();
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-packets-1280x800-light.png') });
        await con.setViewportSize({ width: 375, height: 560 });
      }
      await con.unroute(origin + '/api/nodes/' + hill + '/health');

      await con.locator('[data-testid="console-sign-out"]').tap();
      await con.waitForFunction(() => document.getElementById('console').getAttribute('data-session') === 'signed-out');
      assert.strictEqual(await con.locator('[data-testid="console-status"]').textContent(), 'Signed out of the console.');
      assert.strictEqual(await con.locator('[data-testid="console-account"]').isVisible(), false);
      assert.ok(!(await jarOf()).some((c) => c.name === '__Host-mv_console'), 'the console cookie is gone');
      assert.strictEqual(await con.evaluate(async () => (await fetch('/api/console/me', { cache: 'no-store' })).status), 401,
        'the main session cookie does not sign in the console');
      doorRefusals.set(origin + '/api/nodes/' + hill, 401);
      assert.strictEqual((await viaConsole('/api/nodes/' + hill))[0], 401, 'no MeshView data without a console session');
      assert.strictEqual(await wsOpens(), false, 'no WebSocket without a console session');
      // Chromium logs that refusal (401) as an error: expected here, once.
      const wsRefused = "WebSocket connection to '" + origin.replace(/^http/, 'ws') + "/ws' failed: HTTP Authentication failed; no valid credentials available";
      await waitFor('the refused WebSocket logged', () => cspErrors.includes(wsRefused), 5000);
      cspErrors.splice(cspErrors.indexOf(wsRefused), 1);
      assert.strictEqual((await mainApi('GET', '/account')).status, 200, 'the main session is untouched');
      await hctx.close();
    });

    await step('a console opened without a hand-over says where to start', async () => {
      const p = await ctx.newPage();
      watch(p);
      await p.goto(origin + '/');
      assert.strictEqual(await ready(p), 'ready');
      assert.strictEqual(await p.getAttribute('#console', 'data-session'), 'signed-out');
      assert.strictEqual(await p.locator('[data-testid="console-status"]').textContent(),
        'Not signed in. Open the admin console from a node page in CoreScope.');
      assert.strictEqual(await p.locator('[data-testid="console-sign-out"]').isVisible(), false);
      await p.close();
    });

    await step('the hand-over\'s node, an admin passkey, a key, its setperm and the account\'s report', async () => {
      const ectx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true,
        permissions: ['clipboard-read', 'clipboard-write'] });
      const main = await ectx.newPage();
      watch(main);
      await main.goto(base + '/api/account/config');
      const mainApi = pageApi(main);
      await signInSigned(mainApi, owner);
      const con = await ectx.newPage();
      watch(con);
      const auth = await addAuthenticator(con);
      const reportPosts = [];
      con.on('request', (r) => { if (r.method() === 'POST' && /\/admin-keys$/.test(r.url())) reportPosts.push(r.url()); });
      assert.ok((await submitHandover(con, hill.toUpperCase())).endsWith('&node=' + hill), 'the node goes on in lower case');
      assert.strictEqual(await ready(con), 'ready');
      assert.strictEqual(await con.evaluate(() => location.href), origin + '/', 'the token and the node left the address');
      const T = (id) => con.locator('[data-testid="' + id + '"]');
      await T('console-unlock').waitFor({ state: 'visible' });
      await T('console-setup-more').waitFor({ state: 'visible' }); // after the account's reports are read
      // The account already reported a key for the node (another admin
      // passkey's), so the screen says to unlock with that passkey, and
      // making one is folded away.
      assert.strictEqual(await T('console-setup-hint').textContent(), 'Your account has reported an admin key for this node. If the ' +
        'admin passkey that made it is on this device, unlock with it: a new admin passkey gives a different key, which the node does not know.');
      assert.strictEqual(await T('console-setup').isVisible(), false, 'folded');
      const me = await con.evaluate(() => window.MVConsole.me);
      const handle = crypto.createHash('sha256').update('corescope admin console account v1\0' + ownerAid).digest('hex').slice(0, 32);
      assert.strictEqual(me.account, handle, 'the console names the account by its handle');
      assert.deepStrictEqual([me.idleMs, me.removeWaitMs], [120000, 5000], 'the console\'s times from the config');
      assert.strictEqual(await T('console-node').inputValue(), hill, 'the hand-over\'s node is chosen');
      assert.deepStrictEqual(await T('console-node').locator('option').allTextContents(),
        ['E2E Hilltop · ' + hill.slice(0, 8), 'E2E Valley · ' + valley.slice(0, 8)], 'verified repeaters only, oldest link first');
      assert.strictEqual(await T('console-node-key').textContent(), 'Node key: ' + hill);
      assert.strictEqual(await con.getAttribute('#console-admin', 'data-keys'), 'locked');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-passkey.png'), fullPage: true });

      // Unlock with no admin passkey on this device: the prompt has nothing
      // to offer, and the screen says so calmly.
      await T('console-unlock-go').tap();
      await con.waitForFunction(() => !document.getElementById('console-key-error').hidden, null, { timeout: 30000 });
      assert.strictEqual(await T('console-key-error').textContent(), 'The passkey prompt was closed. Try again when you are ready.');
      assert.deepStrictEqual(await auth.credentials(), [], 'nothing made by an unlock');
      // Make one: open "No admin passkey yet?". The keys unlock at once from
      // its PRF bytes. Its name in the password manager carries the day it
      // was made.
      await T('console-setup-more').locator('summary').tap();
      await T('console-setup').waitFor({ state: 'visible' });
      await T('console-setup-go').tap();
      await con.waitForFunction(() => document.getElementById('console-admin').getAttribute('data-keys') === 'unlocked', null, { timeout: 30000 });
      const creds = await auth.credentials();
      assert.deepStrictEqual(creds.map((c) => [c.rpId, c.isResidentCredential]), [[new URL(origin).hostname, true]]);
      assert.match(creds[0].userName, /^MeshView admin console \u00b7 made \d{4}-\d{2}-\d{2}$/, 'the day it was made, so several can be told apart');
      assert.strictEqual(await T('console-key-error').isVisible(), false);
      assert.deepStrictEqual(reportPosts, [], 'no key, nothing reported');
      // The other browser's report, before this browser has a key.
      await T('console-reports').waitFor({ state: 'visible' });
      assert.deepStrictEqual(await T('console-report-list').locator('li').allTextContents(),
        ['c3c3 c3c3 c3c3 · enrolled · reported by another admin passkey of this account, not checked here']);
      // The steps before commands: unlocked, then enrol, then check.
      const steps = () => con.evaluate(() => document.getElementById('console-steps').hidden ? null
        : [1, 2, 3].map((i) => document.getElementById('console-step-' + i)).map((li) => [li.getAttribute('data-state'), li.getAttribute('aria-current')]));
      const nodeMark = () => con.evaluate(() => { const e = document.getElementById('console-node-status'); return e.hidden ? null : e.textContent; });
      const stepsBefore = [['done', null], ['current', 'step'], ['todo', null]];
      assert.deepStrictEqual([await steps(), await nodeMark()], [stepsBefore, 'Not enrolled yet'], 'no key yet');

      await T('console-create').tap();
      await T('console-enrol').waitFor({ state: 'visible' });
      assert.deepStrictEqual([await steps(), await nodeMark()], [stepsBefore, 'Not enrolled yet'], 'a key, not enrolled');
      assert.deepStrictEqual(await con.evaluate(() => ['console-enrol-title', 'console-fingerprint'].map((id) => document.getElementById(id).checkVisibility())),
        [true, true], 'the card in full: its heading, the fingerprint with the command');
      const cmd = await T('console-setperm').textContent();
      const m = /^setperm ([0-9a-f]{64}) 3$/.exec(cmd);
      assert.ok(m, cmd);
      const key = m[1];
      const stored = (await records(con)).filter((r) => r.kind !== 'mark').map((r) => [r.kind, r.nodePub, r.pubKey]);
      assert.deepStrictEqual(stored, [['node', hill, key]], 'the command shows the key the node\'s record keeps');
      assert.strictEqual(await T('console-fingerprint').textContent(), 'Key fingerprint: ' + key.slice(0, 4) + ' ' + key.slice(4, 8) + ' ' + key.slice(8, 12));
      assert.strictEqual(await T('console-key-status').textContent(), 'Not enrolled yet.');
      // This context's own mark (its own IndexedDB), repeated in the check line.
      const words = (await T('console-mark').textContent()).replace(/^Your console mark: /, '');
      assert.match(words, /^[a-z]+ [a-z]+$/);
      assert.deepStrictEqual(await T('console-check').locator('li').allTextContents(), ['The console mark at the top reads "' + words + '".',
        'This page\'s address is ' + origin + '.', 'You are signed in as companion ' + owner.pk.slice(0, 8) + '.']);
      assert.strictEqual(await T('console-command').isVisible(), true, 'not enrolled yet: the command is shown');
      assert.strictEqual(await T('console-show-command').isVisible(), false);
      // The unlocked bar: the lock and the console's idle time.
      assert.strictEqual(await T('console-keys-bar').isVisible(), true);
      assert.strictEqual(await T('console-idle-note').textContent(), 'They lock after 2 minutes without a command, and when you leave the page.');
      await con.waitForFunction(() => document.getElementById('console-key-note').textContent === 'Recorded on your account.');
      assert.strictEqual(reportPosts.length, 1, 'one report');
      await waitFor('the ingestor stores the pending report', () =>
        sql(`SELECT status FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${hill}' AND admin_key = '${key}'`) === 'pending', 20000);
      assert.deepStrictEqual(await T('console-report-list').locator('li').allTextContents(),
        ['c3c3 c3c3 c3c3 · enrolled · reported by another admin passkey of this account, not checked here'], 'still only the other passkey\'s');
      await T('console-copy').tap();
      await con.waitForFunction(() => document.getElementById('console-copy').textContent === 'Copied');
      assert.strictEqual(await con.evaluate(() => navigator.clipboard.readText()), cmd, 'the clipboard holds the command');
      const sideways = await con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      assert.strictEqual(sideways, false, 'the long key wraps at 375');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-setperm.png'), fullPage: true });
      await con.emulateMedia({ colorScheme: 'dark' });
      assert.strictEqual(await con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, 'dark');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-setperm-dark.png'), fullPage: true });
      await con.setViewportSize({ width: 1280, height: 800 });
      await con.emulateMedia({ colorScheme: 'light' });
      assert.strictEqual(await con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, '1280');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-1280x800-setperm.png'), fullPage: true });
      // The account line and the unlocked bar: in full where there is
      // room; on a phone the short words and no idle sentence.
      const idLine = () => con.evaluate(() => ['.console-long', '.console-short'].map((c) =>
        getComputedStyle(document.querySelector('[data-testid="console-account"] ' + c)).display !== 'none')
        .concat(getComputedStyle(document.getElementById('console-idle-note')).display !== 'none'));
      assert.deepStrictEqual(await idLine(), [true, false, true], '1280: in full');
      await con.setViewportSize({ width: 375, height: 560 });
      assert.deepStrictEqual(await idLine(), [false, true, false], '375: the short words');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-top.png') });

      // Lock, then one tap on unlock: the same key, not reported again.
      // (A failed user verification is not played here: Chromium's virtual
      // authenticator then refuses every later get too.)
      await T('console-lock').tap();
      await con.waitForFunction(() => document.getElementById('console-admin').getAttribute('data-keys') === 'locked' &&
        document.getElementById('console-key-note').textContent === 'Locked.');
      assert.strictEqual(await T('console-enrol').isVisible(), false, 'no command while locked');
      assert.deepStrictEqual([await steps(), await nodeMark()], [null, null], 'locked: no steps, no status mark');
      await T('console-unlock-go').tap();
      await T('console-enrol').waitFor({ state: 'visible', timeout: 30000 });
      assert.strictEqual(await T('console-setperm').textContent(), cmd, 'the same key after unlocking');
      assert.strictEqual(await T('console-create').isVisible(), false);
      await con.waitForFunction(() => document.getElementById('console-report-list').children.length === 1);
      assert.strictEqual(reportPosts.length, 1, 'the account has it: not reported again');

      // Another node: no key yet, no reports.
      await T('console-node').selectOption(valley);
      assert.strictEqual(await T('console-node-key').textContent(), 'Node key: ' + valley);
      await T('console-create').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-enrol').isVisible(), false);
      await con.waitForFunction(() => document.getElementById('console-reports').hidden);

      // pagehide locks the keys; the screen follows within its poll. Its
      // note comes once the account's reports for the node are read, after
      // the locked state.
      await con.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
      await con.waitForFunction(() => document.getElementById('console-admin').getAttribute('data-keys') === 'locked', null, { timeout: 8000 });
      await con.waitForFunction(() => document.getElementById('console-key-note').textContent !== '', null, { timeout: 8000 });
      assert.strictEqual(await T('console-key-note').textContent(), 'The keys locked after a while without a command.');

      // A reload: this browser keeps a node record now, so unlocking
      // comes first and making an admin passkey is folded away.
      await con.reload();
      assert.strictEqual(await ready(con), 'ready');
      await T('console-node').selectOption(hill);
      await T('console-setup-more').waitFor({ state: 'visible' });
      assert.strictEqual(await con.evaluate(() => document.getElementById('console-setup-more').open), false, 'folded');
      assert.strictEqual(await T('console-setup-go').isVisible(), false);
      // The account reported this key, so the screen says to unlock with the
      // passkey that made it rather than make another.
      assert.match(await T('console-setup-hint').textContent(), /^Your account has reported 2 admin keys for this node\. If the admin passkey that made them is on this device, unlock with it/);
      assert.strictEqual(await T('console-keys-bar').isVisible(), false, 'locked: no unlocked bar');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-unlock-again.png'), fullPage: true });

      // A hand-over naming a node the account has not verified: none chosen.
      const con2 = await ectx.newPage();
      watch(con2);
      await submitHandover(con2, selfOnly);
      assert.strictEqual(await ready(con2), 'ready');
      const T2 = (id) => con2.locator('[data-testid="' + id + '"]');
      await T2('console-node-note').waitFor({ state: 'visible' });
      assert.strictEqual(await T2('console-node-note').textContent(),
        'The node in the link (' + selfOnly.slice(0, 8) + '…) is not one of this account\'s repeaters with a verified link.');
      assert.strictEqual(await T2('console-node').inputValue(), '');
      assert.strictEqual(await T2('console-node-key').isVisible(), false);
      assert.strictEqual(await T2('console-unlock').isVisible(), false, 'no key area before a node is chosen');
      await T2('console-sign-out').tap();
      await con2.waitForFunction(() => document.getElementById('console').getAttribute('data-session') === 'signed-out');
      assert.strictEqual(await T2('console-admin').isVisible(), false, 'signed out: the admin screen goes');
      await ectx.close();
    });

    await step('the node page\'s button opens the console in its tab with the node chosen; a refused hand-over is said there', async () => {
      const nctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const main = await nctx.newPage();
      main.setDefaultTimeout(30000);
      await main.goto(base + '/api/account/config');
      const mainApi = pageApi(main);
      assert.strictEqual((await mainApi('GET', '/account/config')).body.adminConsole, true, 'the config offers the console on this host');
      await signInSigned(mainApi, owner);
      await main.goto(base + '/#/nodes/' + hill);
      const block = main.locator('#node-remote [data-testid="node-console"]');
      const open = block.locator('[data-testid="node-console-open"]');
      await open.waitFor({ state: 'visible' });
      assert.deepStrictEqual([await block.locator('h5').textContent(), await open.textContent()], ['Admin console', 'Open the admin console']);
      assert.match(await block.locator('.nr-hint').first().textContent(), /^Work out your admin key for this repeater from your admin passkey/);
      const fits = () => block.evaluate((b) => b.getBoundingClientRect().right <= document.documentElement.clientWidth);
      await shown(main);
      assert.strictEqual(await fits(), true, 'the block fits at 375');
      if (SHOTS_DIR) await blockShot(main, 'node-375x560-console-button.png');
      // The main app's dark theme is its own setting, read at load.
      const theme = async (t) => {
        await main.evaluate((x) => localStorage.setItem('meshcore-theme', x), t);
        await main.reload();
        await open.waitFor({ state: 'visible' });
        await shown(main);
      };
      await theme('dark');
      assert.strictEqual(await fits(), true, 'the block fits at 375, dark');
      if (SHOTS_DIR) await blockShot(main, 'node-375x560-console-button-dark.png');
      await theme('light');

      // A refused hand-over, for real: the session ended since the page was
      // loaded (signed out by a request the page's scripts did not see). The
      // server sends the page back with why, which shows once and leaves the
      // address.
      assert.strictEqual((await pageApi(main)('DELETE', '/account/session')).status, 204, 'signed out behind the page');
      await open.tap();
      const said = main.locator('#node-remote [data-testid="node-console-error"]');
      await said.waitFor({ state: 'visible' });
      assert.strictEqual(await said.textContent(), 'You are signed out. Sign in again, then open the admin console.');
      assert.strictEqual(await main.locator('#node-remote [data-testid="node-console-open"]').count(), 0, 'signed out: no button');
      await main.waitForFunction(() => !location.hash.includes('console-error'));
      assert.strictEqual(main.url(), base + '/#/nodes/' + hill + '?section=node-remote', 'the reason left the address');
      await main.setViewportSize({ width: 1280, height: 800 });
      // The block is drawn again after the resize: wait for its words.
      await said.waitFor({ state: 'visible' });
      assert.strictEqual(await fits(), true, 'the block fits at 1280');
      if (SHOTS_DIR) await blockShot(main, 'node-1280x800-console-refused.png');
      await main.setViewportSize({ width: 375, height: 560 });
      await main.reload();
      await main.locator('#node-remote').waitFor({ state: 'hidden' });
      assert.strictEqual(await said.count(), 0, 'a reload does not say it again');
      await signInSigned(pageApi(main), owner);
      await main.reload();
      await open.waitFor({ state: 'visible' });

      // The real hand-over: the console in this tab, signed in, this node chosen.
      await open.tap();
      await main.waitForURL((u) => u.origin === origin);
      watch(main); // from here on it is the console's page
      assert.strictEqual(await ready(main), 'ready');
      assert.strictEqual(await main.getAttribute('#console', 'data-session'), 'signed-in');
      assert.strictEqual(main.url(), origin + '/', 'the token and the node left the address');
      const T = (id) => main.locator('[data-testid="' + id + '"]');
      await T('console-node-key').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-node').inputValue(), hill, 'the node page\'s node is chosen');
      assert.strictEqual(await T('console-node-key').textContent(), 'Node key: ' + hill);
      assert.strictEqual(await T('console-unlock').isVisible(), true, 'locked: unlock with the admin passkey');
      await T('console-setup-more').waitFor({ state: 'visible' }); // or make one, folded
      assert.strictEqual(await T('console-setup-hint').isVisible(), true, 'the account has keys for it: unlock with that passkey');
      await nctx.close();
    });

    // Decision A in contract v5: the operator must not serve the main app
    // with Referrer-Policy: no-referrer. Here the site's page comes with it,
    // as a proxy would add it: the browser sends the button's POST with
    // Origin: null, and the refusal is a page that says what to change.
    await step('decision A: under Referrer-Policy: no-referrer the button sends Origin: null and gets a readable page saying so', async () => {
      const nctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      try {
        const main = await nctx.newPage();
        main.setDefaultTimeout(30000);
        await main.goto(base + '/api/account/config');
        await signInSigned(pageApi(main), owner);
        // The page as the server sends it, with the policy added. Node asks
        // the loopback address with the page's Host and cookie: r.fetch()
        // would look main.localhost up through the system's resolver, and
        // on Linux that does not know *.localhost names (Chromium does).
        let routeError = null;
        await main.route(base + '/', async (r) => {
          try {
            const cookie = (await r.request().allHeaders()).cookie;
            const res = await rawGet(port, '/', 'main.localhost:' + port, cookie ? { Cookie: cookie } : {});
            const headers = { 'referrer-policy': 'no-referrer' };
            for (const [k, v] of Object.entries(res.headers)) {
              if (k === 'content-length' || k === 'transfer-encoding' || k === 'connection' || k === 'referrer-policy') continue;
              headers[k] = Array.isArray(v) ? v.join(k === 'set-cookie' ? '\n' : ', ') : String(v);
            }
            await r.fulfill({ status: res.status, headers, body: res.body });
          } catch (e) {
            routeError = e;
            await r.abort().catch(() => {});
          }
        });
        // A handler that failed aborted the request, so the navigation
        // fails too: the handler's own error is the one worth reading.
        await main.goto(base + '/#/nodes/' + hill).catch((e) => { if (!routeError) throw e; });
        if (routeError) throw routeError;
        const open = main.locator('#node-remote [data-testid="node-console-open"]');
        await open.waitFor({ state: 'visible' });
        watch(main); // the refusal page: no CSP error, only its own 403
        const [res] = await Promise.all([main.waitForResponse(HANDOVER), open.tap()]);
        assert.strictEqual((await res.request().allHeaders()).origin, 'null', 'the browser sends no origin under the policy');
        assert.deepStrictEqual([res.status(), res.headers().location, res.headers()['content-type']], [403, undefined, 'text/html; charset=utf-8']);
        await main.waitForURL(HANDOVER);
        const page = await main.evaluate(() => ({
          h1: document.querySelector('h1').textContent,
          codes: Array.from(document.querySelectorAll('code'), (c) => c.textContent),
          links: Array.from(document.links, (a) => [a.textContent, a.getAttribute('href')]),
          scripts: document.scripts.length,
          fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        }));
        assert.deepStrictEqual(page, { h1: 'The admin console did not open', codes: ['Origin: null', 'Referrer-Policy: no-referrer', '<meta name="referrer">'],
          links: [['Back to the site', '/']], scripts: 0, fits: true });
        if (SHOTS_DIR) {
          await main.screenshot({ path: path.join(SHOTS_DIR, 'handover-375x560-no-referrer.png') });
          await main.emulateMedia({ colorScheme: 'dark' });
          await main.screenshot({ path: path.join(SHOTS_DIR, 'handover-375x560-no-referrer-dark.png') });
        }
        await main.unroute(base + '/');
        await Promise.all([main.waitForURL(base + '/'), main.locator('a[href="/"]').tap()]);
        assert.strictEqual((await pageApi(main)('GET', '/account')).status, 200, 'still signed in');
      } finally {
        await nctx.close();
      }
    });

    // A played gateway for one browser context (the key move step uses it too):
    // the console's /ws, the gateway's observers and its send endpoint, and
    // a fake Hilltop that answers what goes out through them. g.feeds counts
    // the sockets; g.sent lists each send; g.fopts steers the repeater;
    // g.leftMs is the observer's airtime left, as each read of the
    // observers reports it.
    const OBS = 'e7'.repeat(32);
    async function playGateway(ctx) {
      const hillId = await mc.identityFromSeed(MC.fromHex('a1'.repeat(32)));
      // The live feed: the console's /ws, played here; the latest socket gets
      // the gateway's results and the repeater's packets.
      // dropReq: how many of the next requests (REQ) the observer drops, so
      // a check without a login ends without its 20 s waits.
      const g = { feed: null, feeds: 0, seq: 0, sent: [], fopts: {}, leftMs: 36000, dropReq: 0 };
      const sendFeed = (msg) => { if (g.feed) g.feed.send(JSON.stringify(msg)); };
      g.fake = createFakeRepeater({ mc, MC, MR, identity: hillId, opts: g.fopts,
        emit: (raw, hash) => sendFeed({ type: 'packet', data: { hash, raw_hex: MC.toHex(raw) } }) });
      await ctx.routeWebSocket(origin.replace(/^http/, 'ws') + '/ws', (ws) => { g.feed = ws; g.feeds++; ws.onMessage(() => {}); });
      await ctx.route(origin + '/api/gateway/observers', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ observers: [{ id: OBS.toUpperCase(), name: 'E2E Bench', iata: 'CPH', usable: true, left_ms: g.leftMs, cli: true }], spacing_ms: 0 }) }));
      await ctx.route(origin + '/api/console/nodes/' + hill + '/direct-observers', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ observers: [{ observer_id: OBS, observer_name: 'E2E Bench', packetCount: 3, avgSnr: 7.5 },
          { observer_id: hill, observer_name: 'E2E Hilltop', packetCount: 9, avgSnr: 12 }] }) }));
      await ctx.route(origin + '/api/gateway/tx', async (r) => {
        const req = r.request();
        const body = JSON.parse(req.postData());
        const id = 'e2e' + (++g.seq) + '0'.repeat(29);
        g.sent.push({ body, headers: req.headers() });
        await r.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ id }) });
        setTimeout(async () => {
          sendFeed({ type: 'downlink_result', data: { id, status: 'published' } });
          if (g.dropReq > 0 && MR.parsePacket(MC.fromHex(body.tx)).payloadType === MR.PAYLOAD.REQ) {
            g.dropReq--;
            sendFeed({ type: 'downlink_result', data: { id, status: 'dropped', reason: 'queue_full' } });
            return;
          }
          sendFeed({ type: 'downlink_result', data: { id, status: 'sent' } });
          await g.fake.handle(MC.fromHex(body.tx));
        }, 20);
      });
      return g;
    }

    await step('an access check through a played gateway: not admin, then enrolled, then a new unknown admin marked; then commands and removals', async () => {
      const ectx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const g = await playGateway(ectx);
      const { fake, sent, fopts } = g;
      const main = await ectx.newPage();
      watch(main);
      await main.goto(base + '/api/account/config');
      const mainApi = pageApi(main);
      await signInSigned(mainApi, owner);
      const con = await ectx.newPage();
      watch(con);
      await addAuthenticator(con);
      await submitHandover(con, hill);
      assert.strictEqual(await ready(con), 'ready');
      const T = (id) => con.locator('[data-testid="' + id + '"]');
      await T('console-setup-hint').waitFor({ state: 'visible' });
      await T('console-setup-more').locator('summary').tap();
      await T('console-setup-go').tap();
      await T('console-create').waitFor({ state: 'visible', timeout: 30000 });
      await T('console-create').tap();
      await T('console-enrol').waitFor({ state: 'visible' });
      const key = /^setperm ([0-9a-f]{64}) 3$/.exec(await T('console-setperm').textContent())[1];

      // The observers: only the one that can send, never the node itself.
      await T('console-access').waitFor({ state: 'visible' });
      await con.waitForFunction(() => !document.getElementById('console-access-go').disabled);
      assert.deepStrictEqual(await T('console-access-observer').locator('option').allTextContents(),
        ['E2E Bench (CPH) · SNR 7.5 dB · 36.0 s airtime left', 'Own route\u2026'], 'the observer, then the own route');
      assert.strictEqual(g.feeds, 0, 'no live feed before a check');
      // The check is on the Access tab.
      const checkOnce = async () => {
        await T('console-tab-access').tap();
        await T('console-access-go').tap();
        await con.waitForFunction(() => document.getElementById('console-access').getAttribute('data-state') === 'done', null, { timeout: 30000 });
        return T('console-access-result').textContent();
      };
      const currentTab = () => con.evaluate(() => document.querySelector('#console-tabs [aria-selected="true"]').id.replace('console-tab-', ''));

      // Before the owner's setperm, the repeater logs the key in as a guest.
      let text = await checkOnce();
      assert.match(text, /^Not admin, or not heard\. The node logged this key in without admin\./);
      assert.strictEqual(sent.length, 2, 'a PATH and the blank login, no list request');
      assert.strictEqual(g.feeds, 1, 'the feed opened for the check');

      // The owner runs setperm; the next check reads the list and enrols.
      await fake.setperm(key, 3);
      text = await checkOnce();
      assert.strictEqual(text, 'Enrolled: the node\'s access list shows this key as admin.', text);
      assert.strictEqual(g.feeds, 2, 'a new feed per check');
      // Each entry's words, without its button.
      const entries = () => T('console-access-rows').locator('.console-access-entry').evaluateAll((es) => es.map((e) =>
        [...e.querySelectorAll('.console-access-part')].map((x) => x.textContent).join(' · ')));
      // The account's first list of the node: nothing to be new since.
      assert.deepStrictEqual(await entries(), [key.slice(0, 12) + ' · admin · your admin key · new: no earlier list']);
      assert.strictEqual(await T('console-key-status').textContent(), 'Enrolled: an access list of the node showed this key as admin.');
      // Enrolled: no steps, the header says so, and the card is its
      // status line; the fingerprint goes with the command.
      assert.deepStrictEqual(await con.evaluate(() => [document.getElementById('console-steps').hidden,
        document.getElementById('console-node-status').textContent,
        ...['console-enrol-title', 'console-fingerprint'].map((id) => document.getElementById(id).checkVisibility())]),
      [true, 'Enrolled', false, false]);
      // Each part of an entry is its own chip or line.
      assert.deepStrictEqual(await T('console-access-rows').locator('.console-access-part').evaluateAll((ps) => ps.map((x) => x.className)),
        ['prefix', 'role', 'who', 'new'].map((k) => 'console-access-part console-access-' + k + (k === 'role' || k === 'new' ? ' console-chip' : '')));
      // Enrolled: the setperm command folds behind a button.
      assert.strictEqual(await T('console-command').isVisible(), false, 'nothing left to run');
      await T('console-show-command').tap();
      assert.strictEqual(await T('console-command').isVisible(), true);
      assert.strictEqual(await T('console-setperm').textContent(), 'setperm ' + key + ' 3');
      assert.strictEqual(await T('console-show-command').getAttribute('aria-expanded'), 'true');
      await T('console-show-command').tap();
      assert.strictEqual(await T('console-command').isVisible(), false);
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-enrolled.png'), fullPage: true });
      assert.strictEqual(sent.length, 5);
      const pkts = sent.map((x) => MR.parsePacket(MC.fromHex(x.body.tx)));
      assert.deepStrictEqual(pkts.slice(2).map((p) => [p.payloadType, p.routeType, p.path.length]),
        [[MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, 0], [MR.PAYLOAD.ANON_REQ, MR.ROUTE.DIRECT, 0], [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, 0]]);
      for (const x of sent) {
        assert.deepStrictEqual([x.body.observer.toLowerCase(), x.body.target], [OBS, hill]);
        assert.match(x.headers['content-type'], /^application\/json/);
      }
      await waitFor('the ingestor stores the enrolment and the list', () =>
        sql(`SELECT status FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${hill}' AND admin_key = '${key}'`) === 'enrolled' &&
        sql(`SELECT COUNT(*) FROM account_access_lists WHERE account_id = '${ownerAid}' AND pubkey = '${hill}'`) === '1', 20000);
      // The key store kept it: locked and unlocked, the key reads enrolled.
      await T('console-lock').tap();
      await T('console-unlock').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-access').isVisible(), false, 'no check while locked');
      await T('console-unlock-go').tap();
      await T('console-enrol').waitFor({ state: 'visible', timeout: 30000 });
      assert.strictEqual(await T('console-key-status').textContent(), 'Enrolled: an access list of the node showed this key as admin.');
      await con.waitForFunction(() => !document.getElementById('console-access-go').disabled);
      assert.strictEqual(await T('console-access-result').isVisible(), false, 'a fresh check screen');
      const kinds = (from) => sent.slice(from).map((x) => MR.parsePacket(MC.fromHex(x.body.tx)).payloadType);

      // The tabs: the key's first status on this node (not enrolled
      // yet) chose Access, so neither the check nor the unlock moved the
      // page. Another node and back: an enrolled key lands on Terminal.
      assert.strictEqual(await currentTab(), 'access', 'no jump after a check or an unlock');
      await T('console-node').selectOption(valley);
      await T('console-create').waitFor({ state: 'visible' });
      assert.strictEqual(await currentTab(), 'access', 'no key: Access');
      await T('console-node').selectOption(hill);
      await con.waitForFunction(() => document.getElementById('console-tab-terminal').getAttribute('aria-selected') === 'true');
      // An enrolled key: the command box shows with no check, and
      // its first command sends a PATH first.
      await T('console-cli').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-wait-terminal').isVisible(), false, 'no line before access once the box shows');
      assert.strictEqual(sent.length, 5, 'nothing sent to show it');
      await T('console-cli-text').fill('ver');
      await T('console-cli-go').tap();
      await con.waitForFunction(() => document.querySelectorAll('#console-cli-history li').length === 1, null, { timeout: 40000 });
      assert.deepStrictEqual(kinds(5), [MR.PAYLOAD.PATH, MR.PAYLOAD.TXT_MSG]);
      assert.strictEqual(await con.locator('#console-cli-history li').first().getAttribute('data-kind'), 'reply');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-enrolled-no-check.png'), fullPage: true });
      // Locked and unlocked again: the box comes back empty. Locked on
      // Terminal, the tab says where to go.
      await T('console-lock').tap();
      await T('console-wait-terminal').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-dock').isVisible(), false, 'no command line while locked');
      await T('console-wait-terminal-go').tap();
      await T('console-unlock').waitFor({ state: 'visible' });
      await T('console-unlock-go').tap();
      await T('console-enrol').waitFor({ state: 'visible', timeout: 30000 });
      assert.strictEqual(await currentTab(), 'access', 'a tab the user chose stays');
      await T('console-tab-terminal').tap();
      await T('console-cli').waitFor({ state: 'visible' });
      assert.strictEqual(await con.locator('#console-cli-history li').count(), 0);

      // The node no longer has the key as admin: its owner removed it.
      // A check without a login gets no list (the observer drops
      // the request, so nothing waits), the next one logs in, the node says
      // not admin, and the key steps back to pending, here and on the
      // account. The owner's setperm again and a check enrol it again.
      const markNow = () => con.evaluate(() => { const e = document.getElementById('console-node-status'); return e.hidden ? null : e.textContent; });
      const keyStatus = () => sql(`SELECT status FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${hill}' AND admin_key = '${key}'`);
      await fake.setperm(key, 0);
      const beforeBack = sent.length;
      g.dropReq = 1;
      text = await checkOnce();
      assert.match(text, /^No access list came: The observer dropped it/);
      assert.deepStrictEqual(kinds(beforeBack), [MR.PAYLOAD.PATH, MR.PAYLOAD.REQ]);
      text = await checkOnce();
      assert.match(text, /^Not admin, or not heard\. The node logged this key in without admin\./);
      assert.deepStrictEqual(kinds(beforeBack + 2), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ], 'the next check logs in');
      assert.deepStrictEqual(await T('console-access-notes').locator('p').allTextContents(),
        ['This key no longer counts as enrolled, so its command box stays closed until a check finds it admin again.']);
      assert.deepStrictEqual([await markNow(), await T('console-key-status').textContent()], ['Not enrolled yet', 'Not enrolled yet.']);
      assert.strictEqual(await con.evaluate(() => document.getElementById('console-cli').hidden), true, 'the box stays closed');
      await waitFor('the ingestor stores the key as pending again', () => keyStatus() === 'pending', 20000);
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-stepped-back.png'), fullPage: true });
      await fake.setperm(key, 3);
      const beforeAgain = sent.length;
      text = await checkOnce();
      assert.match(text, /^Enrolled: the node's access list shows this key as admin\./);
      assert.deepStrictEqual(kinds(beforeAgain), [MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ, MR.PAYLOAD.REQ], 'a pending key logs in');
      assert.strictEqual(await markNow(), 'Enrolled');
      assert.strictEqual(await con.evaluate(() => document.getElementById('console-cli').hidden), false, 'the box again');
      await waitFor('the ingestor stores the key as enrolled again', () => keyStatus() === 'enrolled', 20000);

      // A new admin nobody knows: marked, and the key stays enrolled.
      const stranger = 'e5'.repeat(32);
      await fake.setperm(stranger, 3);
      const beforeShort = sent.length;
      text = await checkOnce();
      assert.match(text, /^This key is enrolled, but the list has a new admin entry/);
      assert.deepStrictEqual(kinds(beforeShort), [MR.PAYLOAD.PATH, MR.PAYLOAD.REQ], 'an enrolled key: no login');
      assert.deepStrictEqual(await entries(), [
        key.slice(0, 12) + ' · admin · your admin key',
        stranger.slice(0, 12) + ' · admin · no key you know · new since the last list · Check this: no key you know explains this admin entry',
      ]);
      assert.strictEqual(await con.locator('#console-access-rows li[data-flag="yes"]').count(), 1);
      // The Access tab counts the marked entry; a line above the list
      // names the observer a removal goes through.
      assert.deepStrictEqual(await con.evaluate(() => [document.getElementById('console-tab-access-count').hidden,
        document.getElementById('console-tab-access-count').textContent, document.getElementById('console-tab-access').getAttribute('aria-label')]),
      [false, '1', 'Access, 1 to check']);
      await T('console-access-via').waitFor({ state: 'visible' });
      assert.match(await T('console-access-via-text').textContent(),
        /^Removals go through E2E Bench \(CPH\) · SNR 7\.5 dB · \d+\.\d s airtime left, the observer for commands\.$/);
      // Under it, the airtime warning for that observer;
      // the played observer has airtime, so it is empty and hidden.
      assert.deepStrictEqual(await con.evaluate(() => { const e = document.getElementById('console-access-via-hint');
        return [e.hidden, e.textContent, e.previousElementSibling.id, e.className]; }),
      [true, '', 'console-access-via', 'console-warning']);
      if (SHOTS_DIR) {
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-access-marked.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'dark' });
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-access-marked-dark.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'light' });
        await con.setViewportSize({ width: 1280, height: 800 });
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-1280x800-access-marked.png'), fullPage: true });
        await con.setViewportSize({ width: 375, height: 560 });
      }

      // Commands: the box shows after a list, a blocked one too,
      // with the observers that pass CLI replies on. The removal line's
      // button opens the command line's picker, on Terminal.
      await T('console-access-via-go').tap();
      assert.deepStrictEqual(await con.evaluate(() => [document.querySelector('#console-tabs [aria-selected="true"]').id, document.activeElement.id]),
        ['console-tab-terminal', 'console-cli-observer']);
      await T('console-cli').waitFor({ state: 'visible' });
      assert.deepStrictEqual(await T('console-cli-observer').locator('option').allTextContents(),
        ['E2E Bench (CPH) · SNR 7.5 dB · 36.0 s airtime left']);
      // The page reads the history oldest first; h[0] is the newest.
      const history = () => con.locator('#console-cli-history li').evaluateAll((lis) => lis.map((li) =>
        [li.getAttribute('data-kind'), li.querySelector('.console-cli-command').textContent, li.querySelector('.console-cli-reply').textContent]).reverse());
      const historyLength = (n) => con.waitForFunction((k) => document.querySelectorAll('#console-cli-history li').length === k, n, { timeout: 40000 });
      // A command that would show a secret is refused before anything opens.
      const before = sent.length;
      await T('console-cli-text').fill('get prv.key');
      await T('console-cli-go').tap();
      await T('console-cli-error').waitFor({ state: 'visible' });
      assert.match(await T('console-cli-error').textContent(), /^The console does not send commands that set or show a password, key or token/);
      assert.strictEqual(sent.length, before, 'nothing sent');
      // ver, sent with Enter: one TXT_MSG, its reply in the history. The
      // gateway now reports less airtime left for the observer.
      g.leftMs = 35696;
      await T('console-cli-text').fill('ver');
      await T('console-cli-text').press('Enter');
      await historyLength(1);
      let h = await history();
      assert.deepStrictEqual([h[0][0], h[0][2]], ['reply', 'v1.19.0-fake (Build: 08-Dec-2026)']);
      assert.match(h[0][1], /^ver · reply in \d+\.\d s$/);
      assert.strictEqual(await T('console-cli-error').isVisible(), false);
      assert.strictEqual(await T('console-cli-text').inputValue(), '', 'a reply clears the box');
      assert.strictEqual(sent.length, before + 1, 'one packet, no PATH');
      let p = MR.parsePacket(MC.fromHex(sent[sent.length - 1].body.tx));
      assert.deepStrictEqual([p.payloadType, p.routeType, p.path.length], [MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, 0]);
      assert.match(fake.commands[fake.commands.length - 1], /^[0-9A-Za-z]{2}\|ver$/);
      // The command over, the observers are read again: both
      // pickers and the removal line show the airtime as it is now, in
      // tenths, and the observer chosen stays.
      const left35 = 'E2E Bench (CPH) · SNR 7.5 dB · 35.6 s airtime left';
      await con.waitForFunction((l) => document.querySelector('#console-cli-observer option').textContent === l, left35, { timeout: 10000 });
      assert.deepStrictEqual(await con.evaluate(() => [document.querySelector('#console-access-observer option').textContent,
        document.getElementById('console-access-via-text').textContent, document.getElementById('console-cli-observer').value]),
      [left35, 'Removals go through ' + left35 + ', the observer for commands.', OBS.toUpperCase()]);
      g.leftMs = 36000;
      // The repeater hears it but stays silent: no reply, kept to resend.
      fopts.silent = 'cli';
      await T('console-cli-text').fill('clock');
      await T('console-cli-go').tap();
      await historyLength(2);
      h = await history();
      assert.deepStrictEqual(h[0].slice(0, 2), ['no_reply', 'clock · no reply']);
      assert.match(h[0][2], /^No reply\. .* It may have run anyway: send it again to retry\. The next command sends a PATH first\. If no command gets a reply, Check access shows whether this key is still admin\.$/);
      assert.strictEqual(await T('console-cli-text').inputValue(), 'clock');
      // Sent again by hand: a PATH first, then the command, and its reply.
      delete fopts.silent;
      const again = sent.length;
      await T('console-cli-go').tap();
      await historyLength(3);
      h = await history();
      assert.deepStrictEqual([h[0][0], h[0][2]], ['reply', '12:00 - 8/12/2026 UTC']);
      assert.deepStrictEqual(sent.slice(again).map((x) => MR.parsePacket(MC.fromHex(x.body.tx)).payloadType),
        [MR.PAYLOAD.PATH, MR.PAYLOAD.TXT_MSG]);
      assert.deepStrictEqual(fake.commands.slice(-3).map((c) => c.slice(2)), ['|ver', '|clock', '|clock']);
      // The quick buttons: a read runs at once, an action only
      // fills in its command.
      const quick = (command) => con.locator('[data-testid="console-cli-preset"][data-command="' + command + '"]');
      assert.strictEqual(await con.locator('[data-testid="console-cli-preset"]').count(), 12);
      await T('console-cli-text').fill('get lat');
      await quick('clock').tap();
      await historyLength(4);
      h = await history();
      assert.deepStrictEqual([h[0][0], h[0][2]], ['reply', '12:00 - 8/12/2026 UTC']);
      assert.match(h[0][1], /^clock · reply in \d+\.\d s$/);
      assert.strictEqual(await T('console-cli-text').inputValue(), 'get lat', 'what was typed stays');
      const filled = sent.length;
      await quick('clock sync').tap();
      assert.strictEqual(await T('console-cli-text').inputValue(), 'clock sync');
      assert.strictEqual(sent.length, filled, 'an action sends nothing by itself');
      await T('console-cli-text').fill('');
      // The settings rows: Read runs the get, Enter in a field
      // fills in the set command or says why, and nothing more is sent.
      const row = (key) => con.locator('[data-testid="console-setting"][data-key="' + key + '"]');
      await T('console-tab-settings').tap();
      assert.strictEqual(await con.locator('[data-testid="console-setting"]').count(), 12);
      assert.deepStrictEqual(await con.locator('[data-testid="console-settings-group"]').allTextContents(), ['Adverts', 'Forwarding', 'Timing', 'Node']);
      assert.strictEqual(await row('flood.advert.interval').locator('[data-testid="console-setting-key"]').textContent(), 'flood.advert.interval');
      // Every field in the console in the input colours, dark too: the
      // settings and scope fields were the browser's white.
      const fieldColours = () => con.evaluate(() => {
        const look = (el) => { const c = getComputedStyle(el); return [c.backgroundColor, c.color]; };
        return { want: look(document.getElementById('console-cli-text')),
          got: Array.from(document.querySelectorAll('#console-cli-settings input, #console-cli-settings select, #console-cli-scopes input'), look) };
      });
      for (const scheme of ['dark', 'light']) {
        await con.emulateMedia({ colorScheme: scheme });
        const f = await fieldColours();
        assert.strictEqual(f.got.length, 14, 'twelve settings and two scope fields');
        assert.ok(f.got.every((c) => c[0] === f.want[0] && c[1] === f.want[1]), scheme + ': ' + JSON.stringify(f));
      }
      await row('name').locator('[data-testid="console-setting-read"]').tap();
      await historyLength(5);
      h = await history();
      assert.deepStrictEqual([h[0][0], h[0][2]], ['reply', '> Fake Hill']);
      assert.match(h[0][1], /^get name · reply in \d+\.\d s$/);
      // The newest reply as one line in the command line's bar.
      assert.match(await T('console-cli-last').textContent(), /^get name · reply in \d+\.\d s: > Fake Hill$/);
      assert.strictEqual(await T('console-cli-last').isVisible(), true);
      // Read puts the node's value in its field and under its name, with
      // when it was read; a setting not read shows nothing.
      assert.strictEqual(await row('name').locator('[data-testid="console-setting-value"]').inputValue(), 'Fake Hill');
      assert.match(await row('name').locator('[data-testid="console-setting-now"]').textContent(), /^On the node: Fake Hill · read \d\d:\d\d:\d\d$/);
      assert.strictEqual(await row('name').locator('[data-testid="console-setting-now"]').isVisible(), true);
      assert.strictEqual(await row('flood.max').locator('[data-testid="console-setting-now"]').isVisible(), false);
      // The help texts in one closed group after the rows.
      assert.strictEqual(await T('console-settings-help').evaluate((d) => d.open), false);
      assert.strictEqual(await T('console-settings-help').locator('dd').count(), 12);
      assert.strictEqual(await T('console-settings-help').locator('dd').first().isVisible(), false);
      if (SHOTS_DIR) {
        await row('name').scrollIntoViewIfNeeded();
        for (const scheme of ['dark', 'light']) {
          await con.emulateMedia({ colorScheme: scheme });
          await con.screenshot({ path: path.join(SHOTS_DIR, 'console-settings-read-' + scheme + '.png') });
        }
        await T('console-settings-help').locator('summary').tap();
        await T('console-settings-help').scrollIntoViewIfNeeded();
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-settings-help-open.png') });
        await T('console-settings-help').locator('summary').tap();
      }
      const typed = sent.length;
      // The last row, scrolled to: Fill in lands in the command line, which
      // stays at the bottom of the screen.
      await row('advert.interval').locator('[data-testid="console-setting-value"]').fill('120');
      await row('advert.interval').locator('[data-testid="console-setting-value"]').press('Enter');
      assert.strictEqual(await T('console-cli-text').inputValue(), 'set advert.interval 120');
      const onScreen = () => con.evaluate(() => {
        const r = document.getElementById('console-cli-text').getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight;
      });
      await row('name').scrollIntoViewIfNeeded();
      assert.strictEqual(await onScreen(), true, 'the command line at the bottom, with the last rows');
      await con.locator('[data-testid="console-cli-settings"] h3, [data-testid="console-setting"]').first().scrollIntoViewIfNeeded();
      assert.strictEqual(await onScreen(), true, 'and with the first');
      // The airtime warning stands in the command line's bar, by Send on
      // every command tab. The played observer has airtime, so
      // its words are put there by the page's own MeshSession, to see the bar
      // keep the field on the screen with them.
      assert.strictEqual(await con.evaluate(() => document.getElementById('console-cli-hint').closest('#console-dock') !== null), true,
        'the warning in the command line\'s bar');
      await con.evaluate(() => {
        const e = document.getElementById('console-cli-hint');
        e.textContent = window.MeshSession.airtimeHint({ id: 'x', name: 'E2E Bench', iata: 'CPH', leftMs: 0 });
        e.hidden = false;
      });
      assert.strictEqual(await T('console-cli-hint').isVisible(), true);
      assert.strictEqual(await onScreen(), true, 'and with the airtime warning');
      if (SHOTS_DIR) {
        for (const scheme of ['dark', 'light']) {
          await con.emulateMedia({ colorScheme: scheme });
          await con.screenshot({ path: path.join(SHOTS_DIR, 'console-dock-hint-' + scheme + '.png') });
        }
      }
      await con.evaluate(() => { const e = document.getElementById('console-cli-hint'); e.textContent = ''; e.hidden = true; });
      await row('flood.max').locator('[data-testid="console-setting-value"]').fill('300');
      await row('flood.max').locator('[data-testid="console-setting-fill"]').tap();
      await T('console-cli-error').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-cli-error').textContent(), 'Max flood hops: a whole number of hops from 0 to 64.');
      assert.strictEqual(await T('console-cli-text').inputValue(), 'set advert.interval 120', 'left as it was');
      assert.strictEqual(sent.length, typed, 'Fill in sends nothing');
      await row('repeat').locator('select').selectOption('off');
      await row('repeat').locator('[data-testid="console-setting-fill"]').tap();
      assert.strictEqual(await T('console-cli-text').inputValue(), 'set repeat off');
      assert.strictEqual(await T('console-cli-error').isVisible(), false, 'a good value clears the error');
      // A delay with a comma is refused, with a point it is filled in.
      await row('txdelay').locator('[data-testid="console-setting-value"]').fill('1,2');
      await row('txdelay').locator('[data-testid="console-setting-value"]').press('Enter');
      await T('console-cli-error').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-cli-error').textContent(), 'Flood retransmit delay: a number from 0 to 2; use a point for decimals, as in 0.5.');
      await row('txdelay').locator('[data-testid="console-setting-value"]').fill('1.2');
      await row('txdelay').locator('[data-testid="console-setting-fill"]').tap();
      assert.strictEqual(await T('console-cli-text').inputValue(), 'set txdelay 1.2');
      await row('loop.detect').locator('select').selectOption('moderate');
      await row('loop.detect').locator('[data-testid="console-setting-fill"]').tap();
      assert.strictEqual(await T('console-cli-text').inputValue(), 'set loop.detect moderate');
      assert.strictEqual(sent.length, typed, 'still nothing sent');
      await T('console-cli-text').fill('');
      // The scope tools: Add fills in region put, Send runs it, the
      // note about saving shows until Save scopes and Send answer OK.
      const scope = (label) => T('console-cli-scopes').locator('[data-testid="console-scopes-button"]', { hasText: new RegExp('^' + label + '$') });
      await T('console-tab-scopes').tap();
      assert.strictEqual(await T('console-scopes-unsaved').isVisible(), false);
      await T('console-scopes-name').fill('a b');
      await scope('Add').tap();
      await T('console-cli-error').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-cli-error').textContent(), 'Scope: 1 to 30 bytes of letters, digits, - $ or #, without spaces.');
      await T('console-scopes-name').fill('dk-aar');
      await scope('Add').tap();
      assert.strictEqual(await T('console-cli-text').inputValue(), 'region put dk-aar');
      await T('console-cli-go').tap();
      await historyLength(6);
      await T('console-scopes-unsaved').waitFor({ state: 'visible' });
      assert.match(await T('console-scopes-unsaved').textContent(), /^This node has scope changes that are not saved yet\./);
      assert.deepStrictEqual([fake.regions, fake.savedRegions], [['dk-aar'], []]);
      await scope('Save scopes').tap();
      assert.strictEqual(await T('console-cli-text').inputValue(), 'region save');
      await T('console-cli-go').tap();
      await historyLength(7);
      await T('console-scopes-unsaved').waitFor({ state: 'hidden' });
      assert.deepStrictEqual(fake.savedRegions, ['dk-aar']);
      h = await history();
      assert.deepStrictEqual(h.slice(0, 2).map((x) => [x[0], x[2]]), [['reply', 'OK'], ['reply', 'OK - (flood allowed)']]);
      // Show scopes: the list of several lines whole in the bar on Scopes,
      // not only its first line.
      fopts.regionList = '*^ F\n dk-oj F\n dk F\n eu F';
      await scope('Show scopes').tap();
      await historyLength(8);
      assert.match(await T('console-cli-last').textContent(), /^region · reply in \d+\.\d s:\n\*\^ F\n dk-oj F\n dk F\n eu F$/);
      assert.strictEqual(await T('console-cli-last').isVisible(), true);
      // A neighbors reply: a row per neighbour, named from
      // MeshView's resolve-hops in one read through the console's door; a
      // prefix MeshView does not know says so; the reply as sent in a fold.
      fopts.neighbors = 'B2B2B2B2:8:55\n0A0B0C0D:300:-20';
      const lookups = [];
      const onLookup = (req) => { if (req.url().includes('/api/resolve-hops')) lookups.push(req.url().slice(origin.length)); };
      con.on('request', onLookup);
      // Back to Terminal by the keyboard: Scopes, Settings, Terminal, from
      // the top of the page.
      await con.evaluate(() => window.scrollTo(0, 0));
      await T('console-tab-scopes').focus();
      await con.keyboard.press('ArrowLeft');
      await con.keyboard.press('ArrowLeft');
      assert.deepStrictEqual([await currentTab(), await con.evaluate(() => document.activeElement.id)], ['terminal', 'console-tab-terminal']);
      // The newest reply, which came while the history was hidden, is
      // scrolled into view between the tabs and the command line;
      // the tab with the focus stays in view.
      const newestShown = () => con.evaluate(() => {
        const box = (id) => document.getElementById(id).getBoundingClientRect();
        const li = document.querySelector('#console-cli-history li:last-child').getBoundingClientRect();
        const tabs = box('console-tabs'), dock = box('console-dock'), tab = box('console-tab-terminal');
        return { newest: li.top >= tabs.bottom - 1 && li.bottom <= dock.top + 1, tab: tab.top >= 0 && tab.bottom <= window.innerHeight };
      });
      assert.deepStrictEqual(await newestShown(), { newest: true, tab: true }, 'the newest reply in view on Terminal');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-terminal-newest.png') });
      assert.strictEqual(await T('console-cli-last').isVisible(), false, 'Terminal shows the history itself');
      await quick('neighbors').tap();
      await historyLength(9);
      const nb = con.locator('#console-cli-history li').last().locator('.console-neighbours');
      await nb.locator('td', { hasText: 'E2E Valley' }).waitFor();
      con.off('request', onLookup);
      const nbView = await nb.evaluate((el) => ({
        note: el.querySelector('.console-note').textContent,
        head: Array.from(el.querySelectorAll('th'), (th) => th.textContent),
        rows: Array.from(el.querySelectorAll('tbody tr'), (tr) => Array.from(tr.children, (td) => td.textContent)),
        fold: [el.querySelector('details summary').textContent, el.querySelector('details pre').textContent, el.querySelector('details').open],
      }));
      assert.deepStrictEqual(nbView, {
        note: '2 neighbours, newest heard first.',
        head: ['Neighbour', 'Prefix', 'Heard', 'SNR'],
        rows: [['E2E Valley', 'B2B2B2B2', '8 s ago', '13.8 dB'], ['Unknown node', '0A0B0C0D', '5 min ago', '-5.0 dB']],
        fold: ['The reply as sent', fopts.neighbors, false],
      });
      assert.deepStrictEqual(lookups, ['/api/resolve-hops?hops=b2b2b2b2,0a0b0c0d'], 'one read for the reply');
      assert.match(await con.locator('#console-cli-history li').last().locator('.console-cli-command').textContent(), /^neighbors · reply in \d+\.\d s$/);
      // The newest entry is scrolled to, its start above the command line.
      const near = await con.evaluate(() => {
        const li = document.querySelector('#console-cli-history li:last-child').getBoundingClientRect();
        const dock = document.getElementById('console-dock').getBoundingClientRect();
        const tabs = document.getElementById('console-tabs').getBoundingClientRect();
        return { top: Math.round(li.top), tabsBottom: Math.round(tabs.bottom), dockTop: Math.round(dock.top), dockBottom: Math.round(dock.bottom), h: window.innerHeight };
      });
      assert.ok(near.top >= near.tabsBottom - 1 && near.top < near.dockTop, 'the newest in view: ' + JSON.stringify(near));
      assert.ok(near.dockBottom <= near.h + 1, 'the command line at the bottom: ' + JSON.stringify(near));

      // Each tab at 375 light and dark and at 1280: nothing scrolls
      // sideways, and on the command tabs the command line is on screen.
      // The shots start at the tab row, as after a scroll down to it; the
      // command line's bar is measured at the top of the page too.
      const tabShots = async (size, scheme) => {
        for (const name of ['terminal', 'settings', 'scopes', 'access']) {
          await T('console-tab-' + name).click();
          const look = [];
          for (const where of ['top', 'tabs']) {
            look.push(await con.evaluate((w) => {
              const tabs = document.getElementById('console-tabs');
              window.scrollTo(0, w === 'top' ? 0 : tabs.parentElement.querySelector('#console-node-key').getBoundingClientRect().bottom + window.scrollY);
              const r = document.getElementById('console-cli-text').getBoundingClientRect();
              const bar = document.getElementById('console-dock').getBoundingClientRect();
              const last = document.getElementById('console-cli-last');
              return { sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                line: r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight, bar: Math.round(bar.height),
                last: Math.round(last.getBoundingClientRect().height), cap: parseFloat(getComputedStyle(last).maxHeight) };
            }, where));
          }
          const cmd = name !== 'access';
          assert.deepStrictEqual(look.map((l) => [l.sideways, l.line]), [[false, cmd], [false, cmd]], name + ' at ' + size + ' ' + scheme);
          // The newest reply shows whole up to its cap (about five lines on a
          // phone, ten on a desktop), then scrolls; the rest of the bar
          // stays as low as with one line.
          const phone = size === '375x560';
          assert.ok(look[1].cap <= (phone ? 86 : 171) && look[1].last <= look[1].cap + 1, 'the reply keeps to its cap: ' + JSON.stringify(look[1]));
          assert.ok(!cmd || look[1].bar - look[1].last <= (phone ? 103 : 93), 'the bar stays low: ' + JSON.stringify(look[1]));
          if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-' + size + '-tab-' + name + '-' + scheme + '.png') });
        }
        await T('console-tab-terminal').click();
      };
      await tabShots('375x560', 'light');
      await con.emulateMedia({ colorScheme: 'dark' });
      await tabShots('375x560', 'dark');
      await con.setViewportSize({ width: 1280, height: 800 });
      await con.emulateMedia({ colorScheme: 'light' });
      await tabShots('1280x800', 'light');
      // Removals, back on a phone. The owner's companion is made
      // admin from its own client; a check lists it with the others, each
      // with what the console can do about it.
      await con.setViewportSize({ width: 375, height: 560 });
      await fake.setperm(owner.pk, 3);
      text = await checkOnce();
      assert.strictEqual(text, 'Still enrolled: the node\'s access list shows this key as admin. Check the marked entries.',
        'the companion does not block; the stranger is still marked');
      assert.deepStrictEqual(await entries(), [
        key.slice(0, 12) + ' · admin · your admin key',
        stranger.slice(0, 12) + ' · admin · no key you know · Check this: no key you know explains this admin entry',
        owner.pk.slice(0, 12) + ' · admin · your companion · new since the last list',
      ]);
      const offers = () => con.locator('#console-access-rows li').evaluateAll((lis) => lis.map((li) => {
        const b = li.querySelector('.console-access-remove');
        return b ? [b.getAttribute('data-offer'), b.textContent, b.getAttribute('aria-label')] : null;
      }));
      assert.deepStrictEqual(await offers(), [
        ['request', 'Remove…', 'Request the removal of your admin key ' + key.slice(0, 12)],
        ['remove', 'Remove…', 'Remove ' + stranger.slice(0, 12)],
        ['remove', 'Remove…', 'Remove ' + owner.pk.slice(0, 12)],
      ]);
      // "New since the last list" compares with the list the account holds,
      // which the ingestor writes a moment after a check: wait for it, as a
      // person reading the list would.
      await waitFor('the ingestor stores the list with the companion', () =>
        sql(`SELECT entries FROM account_access_lists WHERE account_id = '${ownerAid}' AND pubkey = '${hill}'`) ===
          key.slice(0, 12) + '03' + stranger.slice(0, 12) + '03' + owner.pk.slice(0, 12) + '03', 20000);
      const removeButton = (i) => con.locator('#console-access-rows li').nth(i).locator('.console-access-remove');
      const removeState = (s) => con.waitForFunction((x) => document.getElementById('console-remove').getAttribute('data-state') === x, s,
        { timeout: 40000 });
      const removeLines = () => con.locator('#console-remove-result li').evaluateAll((lis) => lis.map((li) =>
        [li.getAttribute('data-kind'), li.textContent]));
      const noSideways = () => con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

      // The companion: its full key, a warning first; cancelled, nothing sent.
      const beforeRemove = sent.length;
      await removeButton(2).tap();
      await T('console-remove').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-remove-text').textContent(), 'Remove ' + owner.pk.slice(0, 12) + ' from the node? The console ' +
        'sends "setperm ' + owner.pk + ' 0" through the observer for commands, waits 5 s for the node to save its list, then reads ' +
        'the list again: two packets on air, four when no list comes the first time.');
      assert.match(await T('console-remove-observer').textContent(), /^Observer: E2E Bench \(CPH\) · /, 'the observer it goes through');
      assert.strictEqual(await T('console-remove-note').isVisible(), false, 'the full key: no prefix caveat');
      assert.strictEqual(await T('console-remove-warning').textContent(), 'This is your companion. Removing it ends that client\'s ' +
        'admin on this node, and only another admin client can give it back.');
      assert.deepStrictEqual([await T('console-remove-go').textContent(), await T('console-remove-cancel').textContent()], ['Remove', 'Cancel']);
      assert.strictEqual(await noSideways(), false, 'the confirmation at 375');
      if (SHOTS_DIR) {
        await T('console-remove').screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-remove-companion.png') });
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-remove-companion-page.png'), fullPage: true });
      }
      await T('console-remove-cancel').tap();
      assert.strictEqual(await T('console-remove').isVisible(), false);
      assert.strictEqual(sent.length, beforeRemove, 'nothing sent');

      // The unknown admin: CoreScope does not know its key, so its prefix.
      await removeButton(1).tap();
      await T('console-remove').waitFor({ state: 'visible' });
      assert.match(await T('console-remove-text').textContent(), new RegExp('^Remove ' + stranger.slice(0, 12) + ' from the node\\? ' +
        'The console sends "setperm ' + stranger.slice(0, 12) + ' 0" through'));
      assert.match(await T('console-remove-note').textContent(), /^CoreScope does not know this key, so the console sends its first 6 bytes\./);
      assert.strictEqual(await T('console-remove-warning').isVisible(), false);
      await T('console-remove-go').tap();
      await removeState('running');
      assert.deepStrictEqual(await con.evaluate(() => ['console-access-go', 'console-cli-go', 'console-cli-observer', 'console-remove-go',
        'console-remove-cancel'].map((id) => document.getElementById(id).disabled)
        .concat(Array.from(document.querySelectorAll('.console-access-remove')).map((b) => b.disabled))),
        [true, true, true, true, true, true, true, true], 'one thing at a time: no check, command or other removal meanwhile');
      await con.waitForFunction(() => document.getElementById('console-remove-progress').textContent ===
        'Waiting 5 s for the repeater to save its list…', null, { timeout: 20000 });
      await removeState('done');
      assert.deepStrictEqual(await removeLines(), [['gone', stranger.slice(0, 12) + ': removed. The node\'s access list no longer ' +
        'has it (seen in the node\'s memory).']]);
      assert.strictEqual(await T('console-remove-cancel').textContent(), 'Close');
      assert.strictEqual(await T('console-remove-go').isVisible(), false);
      assert.deepStrictEqual(sent.slice(beforeRemove).map((x) => MR.parsePacket(MC.fromHex(x.body.tx)))
        .map((q) => [q.payloadType, q.routeType, q.path.length]),
        [[MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, 0], [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, 0]], 'the setperm and the list request, no PATH');
      assert.strictEqual(fake.commands[fake.commands.length - 1].slice(2), '|setperm ' + stranger.slice(0, 12) + ' 0');
      assert.strictEqual(fake.acl.has(stranger), false, 'the repeater removed it');
      // The check screen draws the list read after it.
      assert.strictEqual(await T('console-access-result').textContent(), 'Still enrolled: the node\'s access list shows this key as admin.');
      assert.strictEqual(await T('console-access').getAttribute('data-verdict'), 'ok', 'nothing left to check');
      assert.deepStrictEqual(await entries(), [
        key.slice(0, 12) + ' · admin · your admin key',
        owner.pk.slice(0, 12) + ' · admin · your companion',
      ]);
      assert.strictEqual(await con.evaluate(() => Array.from(document.querySelectorAll('.console-access-remove, #console-access-go, ' +
        '#console-cli-go')).every((b) => !b.disabled)), true, 'the controls come back');
      await waitFor('the ingestor stores the list read after the removal', () =>
        sql(`SELECT entries FROM account_access_lists WHERE account_id = '${ownerAid}' AND pubkey = '${hill}'`) ===
          key.slice(0, 12) + '03' + owner.pk.slice(0, 12) + '03', 20000);
      assert.strictEqual(await noSideways(), false, 'the result at 375');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-removed.png'), fullPage: true });
      await con.emulateMedia({ colorScheme: 'dark' });
      assert.strictEqual(await noSideways(), false, 'the result, dark');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-removed-dark.png'), fullPage: true });
      await con.setViewportSize({ width: 1280, height: 800 });
      await con.emulateMedia({ colorScheme: 'light' });
      assert.strictEqual(await noSideways(), false, 'the result at 1280');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-1280x800-removed.png'), fullPage: true });

      // Your own admin key: requested, not removed. Nothing on air; the
      // key screen shows the owner's command with 0, the account records it.
      await con.setViewportSize({ width: 375, height: 560 });
      const beforeRequest = sent.length;
      await removeButton(0).tap();
      await removeState('ask');
      assert.match(await T('console-remove-text').textContent(), /^Your admin key cannot remove itself/);
      assert.strictEqual(await T('console-remove-go').textContent(), 'Request removal');
      assert.strictEqual(await con.locator('#console-remove-result li').count(), 0, 'the last result cleared');
      await T('console-remove-go').tap();
      await removeState('done');
      assert.deepStrictEqual(await removeLines(), [['requested', 'Removal requested. Run the command shown under "Your admin key ' +
        'for the node" from your own admin client; that client\'s access list confirms it.']]);
      assert.strictEqual(await T('console-key-status').textContent(), 'Removal requested: run the command below from your own admin ' +
        'client, then check that client\'s access list. To use this key again later, run it with 3 instead of 0.');
      assert.strictEqual(await T('console-setperm').textContent(), 'setperm ' + key + ' 0');
      assert.strictEqual(sent.length, beforeRequest, 'nothing on air');
      await waitFor('the ingestor stores the request', () =>
        sql(`SELECT status FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${hill}' AND admin_key = '${key}'`) ===
          'removal_requested', 20000);
      assert.strictEqual(await noSideways(), false, 'the request at 375');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-remove-requested.png'), fullPage: true });

      // Locking the keys clears the box: after unlocking, no box and no
      // history until a check reads the list again.
      const boxHidden = () => con.evaluate(() => document.getElementById('console-cli').hidden);
      await T('console-lock').click();
      await T('console-unlock').waitFor({ state: 'visible' });
      assert.strictEqual(await boxHidden(), true);
      await T('console-unlock-go').click();
      await T('console-enrol').waitFor({ state: 'visible', timeout: 30000 });
      assert.strictEqual(await boxHidden(), true, 'no box before a check');
      await T('console-tab-terminal').tap();
      assert.strictEqual(await T('console-wait-terminal').isVisible(), true, 'Terminal says a check comes first');
      assert.strictEqual(await con.locator('#console-cli-history li').count(), 0, 'the history is gone');
      assert.strictEqual(await T('console-remove').isVisible(), false, 'no removal panel either');
      assert.strictEqual(await T('console-setperm').textContent(), 'setperm ' + key + ' 0', 'the key store kept the request');
      await ectx.close();
    });

    await step('the account page shows a verified repeater\'s keys and last access list, read when the block is opened', async () => {
      const actx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const main = await actx.newPage();
      main.setDefaultTimeout(30000);
      await main.goto(base + '/api/account/config');
      const mainApi = pageApi(main);
      await signInSigned(mainApi, owner);
      const reads = [];
      main.on('request', (q) => {
        const m = /\/api\/account\/nodes\/([0-9a-f]{64})\/admin-keys$/.exec(q.url());
        if (m) reads.push(m[1]);
      });
      const card = (pk) => main.locator('[data-testid="account-owner-card"][data-pubkey="' + pk + '"]');
      const block = (pk) => card(pk).locator('[data-testid="account-admin-keys"]');
      const settled = (pk, state) => card(pk).locator('.acct-adminkeys-body[data-state="' + state + '"]').waitFor();
      const openBlock = async (pk, state) => {
        // #1617: the block sits in the node's row, which opens with a tap.
        const toggle = card(pk).locator('[data-testid="account-owner-toggle"]');
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.tap();
        await block(pk).locator('summary').tap();
        await settled(pk, state || 'ready');
      };
      const rows = (pk, id) => block(pk).locator('[data-testid="' + id + '"] li').evaluateAll((lis) =>
        lis.map((li) => [li.textContent, li.getAttribute('data-flag')]));
      const summary = (pk) => block(pk).locator('[data-testid="account-admin-keys-summary"]').textContent();
      const noSideways = () => main.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      // first: right after the goto to ?tab=links&node=<Hill>, whose address
      // opens Hill's row, so its block is seen (review F5a). #1762: an
      // opened row is put in the address, so after Valley was opened a
      // reload opens Valley's row, not Hill's; openBlock opens a closed
      // row itself.
      const cardsShown = async (first) => {
        await block(hill).waitFor({ state: first ? 'visible' : 'attached' });
        await shown(main);
      };
      await main.goto(base + '/#/account?tab=links&node=' + hill);
      await cardsShown(true);
      assert.deepStrictEqual([await block(hill).count(), await block(valley).count(), await block(selfOnly).count()], [1, 1, 0],
        'verified repeaters only: none on the self-reported link');
      assert.strictEqual(await block(hill).evaluate((d) => d.open), false, 'closed');
      assert.strictEqual(await block(hill).locator('summary').textContent(), 'Admin keys and access list');
      assert.deepStrictEqual(reads, [], 'nothing read before a block is opened');

      // The real reports: the keys the browsers of this run made and the
      // seeded one, and the list read after the removal.
      const stored = sql(`SELECT admin_key || ' ' || status FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${hill}'
        ORDER BY first_at, admin_key`).split('\n').map((l) => l.split(' '));
      const asked = stored.find((k) => k[1] === 'removal_requested')[0];
      assert.ok(stored.some((k) => k[0] === otherKey && k[1] === 'enrolled'), 'another browser\'s key is stored too');
      assert.strictEqual(sql(`SELECT entries FROM account_access_lists WHERE account_id = '${ownerAid}' AND pubkey = '${hill}'`),
        asked.slice(0, 12) + '03' + owner.pk.slice(0, 12) + '03', 'the list read after the removal');
      await openBlock(hill);
      assert.deepStrictEqual(reads, [hill], 'one read, for this node');
      const WORD = { pending: 'pending', enrolled: 'enrolled', removal_requested: 'removal requested' };
      const keyRows = await rows(hill, 'account-admin-keys-keys');
      assert.strictEqual(keyRows.length, stored.length, 'every stored key');
      keyRows.forEach(([t, flag], i) => {
        assert.match(t, new RegExp('^' + stored[i][0].slice(0, 12) + ' · ' + WORD[stored[i][1]] + ' · since \\S'), t);
        assert.strictEqual(flag, null);
      });
      assert.match(await summary(hill), /^Read .+: 2 admin entries, none to check\.$/);
      assert.deepStrictEqual(await rows(hill, 'account-admin-keys-list'), [
        [asked.slice(0, 12) + ' · admin · one of your admin keys, removal requested', null],
        [owner.pk.slice(0, 12) + ' · admin · your companion', null]]);
      assert.strictEqual(await block(hill).locator('p', { hasText: 'Another account also owns this node' }).count(), 0, 'no co-owner');
      assert.strictEqual(await noSideways(), false, 'the reports at 375');
      if (SHOTS_DIR) await card(hill).screenshot({ path: path.join(SHOTS_DIR, 'account-375x560-admin-keys.png') });
      await block(hill).locator('summary').tap();
      await block(hill).locator('summary').tap();
      assert.deepStrictEqual(reads, [hill], 'closed and opened again: not read again');

      // A verified repeater with no reports.
      assert.strictEqual(sql(`SELECT COUNT(*) FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${valley}'`), '0');
      await openBlock(valley);
      assert.deepStrictEqual(reads, [hill, valley]);
      assert.deepStrictEqual((await block(valley).locator('.acct-adminkeys-body > p').allTextContents()).slice(1), [
        'Your admin console has reported no admin key for this node.',
        'No access list yet. The admin console reads one when it checks the node.']);

      // A failed read: the server's words and "Try again", which reads again.
      await actx.route(base + '/api/account/nodes/' + valley + '/admin-keys', (r) => r.fulfill({ status: 500, contentType: 'application/json',
        body: JSON.stringify({ error: 'could not read the admin keys' }) }), { times: 1 });
      await main.reload();
      await cardsShown();
      await openBlock(valley, 'error');
      assert.strictEqual(await block(valley).locator('[role="alert"]').textContent(), 'This did not load: could not read the admin keys.');
      await block(valley).locator('[data-testid="account-admin-keys-retry"]').tap();
      await settled(valley, 'ready');
      assert.strictEqual(await block(valley).locator('[data-testid="account-admin-keys-retry"]').count(), 0);

      // The marks, on the server's own answer with an entry no key explains
      // and a removed key back in the list, and a co-owner.
      const real = (await mainApi('GET', '/account/nodes/' + hill + '/admin-keys')).body;
      assert.deepStrictEqual(Object.keys(real).sort(), ['accessList', 'coOwners', 'keys', 'max']);
      assert.deepStrictEqual(Object.keys(real.accessList.entries[0]).sort(), ['admin', 'backAfterRemoval', 'key', 'known', 'perms', 'prefix', 'status']);
      const played = JSON.parse(JSON.stringify(real));
      played.coOwners = true;
      played.keys.forEach((k) => { if (k.key === asked) k.status = 'removed'; });
      Object.assign(played.accessList.entries[0], { status: 'removed', backAfterRemoval: true });
      played.accessList.entries.push({ prefix: 'e5e5e5e5e5e5', perms: 3, admin: true, known: '', backAfterRemoval: false });
      const showPlayed = async () => {
        await actx.route(base + '/api/account/nodes/' + hill + '/admin-keys', (r) => r.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify(played) }), { times: 1 });
        await main.reload();
        await cardsShown();
        await openBlock(hill);
      };
      await showPlayed();
      assert.match(await summary(hill), /^Read .+: 3 admin entries, 2 to check\.$/);
      assert.deepStrictEqual(await rows(hill, 'account-admin-keys-list'), [
        [asked.slice(0, 12) + ' · admin · one of your admin keys, removed (seen in the node’s memory) · Check this: it was ' +
          'reported removed, and it is back', 'yes'],
        [owner.pk.slice(0, 12) + ' · admin · your companion', null],
        ['e5e5e5e5e5e5 · admin · no key you know · Check this: no key you know explains this admin entry', 'yes']]);
      assert.strictEqual(await block(hill).locator('p', { hasText: 'Another account also owns this node' }).count(), 1);
      const colours = await block(hill).locator('[data-testid="account-admin-keys-list"] li').evaluateAll((lis) =>
        lis.map((li) => getComputedStyle(li).color));
      assert.notStrictEqual(colours[0], colours[1], 'a marked entry stands out');
      assert.strictEqual(colours[0], colours[2]);
      assert.strictEqual(await noSideways(), false, 'the marks at 375');
      if (SHOTS_DIR) await card(hill).screenshot({ path: path.join(SHOTS_DIR, 'account-375x560-admin-keys-marked.png') });
      await main.evaluate(() => localStorage.setItem('meshcore-theme', 'dark'));
      await showPlayed();
      assert.strictEqual(await noSideways(), false, 'the marks at 375, dark');
      if (SHOTS_DIR) await card(hill).screenshot({ path: path.join(SHOTS_DIR, 'account-375x560-admin-keys-marked-dark.png') });
      await main.evaluate(() => localStorage.setItem('meshcore-theme', 'light'));
      await main.setViewportSize({ width: 1280, height: 800 });
      await showPlayed();
      assert.strictEqual(await noSideways(), false, 'the marks at 1280');
      if (SHOTS_DIR) await card(hill).screenshot({ path: path.join(SHOTS_DIR, 'account-1280x800-admin-keys-marked.png') });
      await actx.close();
    });

    await step('a node moved to another admin passkey through a played gateway; then back in after losing that one', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const g = await playGateway(ctx);
      const { fake, sent } = g;
      const main = await ctx.newPage();
      watch(main);
      await main.goto(base + '/api/account/config');
      await signInSigned(pageApi(main), owner);
      const con = await ctx.newPage();
      watch(con);
      const auth = await addAuthenticator(con);
      await submitHandover(con, hill);
      assert.strictEqual(await ready(con), 'ready');
      const T = (id) => con.locator('[data-testid="' + id + '"]');
      const noSideways = () => con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      const checkOnce = async () => {
        await T('console-access-go').tap();
        await con.waitForFunction(() => document.getElementById('console-access').getAttribute('data-state') === 'done', null, { timeout: 30000 });
        return T('console-access-result').textContent();
      };
      const entries = () => T('console-access-rows').locator('.console-access-entry').evaluateAll((es) => es.map((e) =>
        [...e.querySelectorAll('.console-access-part')].map((x) => x.textContent).join(' · ')));
      const keyStatus = (k) => sql(`SELECT status FROM account_admin_keys WHERE account_id = '${ownerAid}' AND pubkey = '${hill}' AND admin_key = '${k}'`);
      // A fresh admin passkey on this browser, its key for Hilltop, enrolled
      // by the owner's own client and a check.
      const makeAndEnrol = async () => {
        await T('console-setup-more').waitFor({ state: 'visible' });
        if (!(await con.evaluate(() => document.getElementById('console-setup-more').open))) await T('console-setup-more').locator('summary').tap();
        await T('console-setup-go').tap();
        await T('console-create').waitFor({ state: 'visible', timeout: 30000 });
        await T('console-create').tap();
        await T('console-enrol').waitFor({ state: 'visible' });
        const k = /^setperm ([0-9a-f]{64}) 3$/.exec(await T('console-setperm').textContent())[1];
        await con.waitForFunction(() => !document.getElementById('console-access-go').disabled);
        await fake.setperm(k, 3);
        assert.strictEqual(await checkOnce(), 'Enrolled: the node\'s access list shows this key as admin.');
        return k;
      };
      const keyA = await makeAndEnrol();
      const storedList = () => sql(`SELECT entries FROM account_access_lists WHERE account_id = '${ownerAid}' AND pubkey = '${hill}'`);
      await waitFor('the ingestor stores the key and the list it read', () => keyStatus(keyA) === 'enrolled' &&
        storedList() === keyA.slice(0, 12) + '03', 20000);
      const credsA = (await auth.credentials()).map((c) => c.credentialId);
      assert.strictEqual(credsA.length, 1);

      // Enrolled: the key card offers the move.
      assert.strictEqual(await T('console-move-open').textContent(), 'Move to another admin passkey…');
      await T('console-move-open').tap();
      await T('console-move').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-move').getAttribute('data-state'), 'choose');
      assert.match(await T('console-move-text').textContent(), /^Your admin key for this node then comes from another admin passkey/);
      if (SHOTS_DIR) await T('console-move').screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-move-choose.png') });
      // A new admin passkey: made in the tap, then the confirmation.
      await T('console-move-make').tap();
      await con.waitForFunction(() => document.getElementById('console-move').getAttribute('data-state') === 'ask', null, { timeout: 30000 });
      const credsAB = (await auth.credentials()).map((c) => c.credentialId);
      assert.strictEqual(credsAB.length, 2, 'a second admin passkey');
      const idB = credsAB.find((id) => !credsA.includes(id));
      // Asked for again before it counts (one get more than the first
      // passkey, made by "Make" and never unlocked since).
      const signs = Object.fromEntries((await auth.credentials()).map((c) => [c.credentialId, c.signCount]));
      assert.strictEqual(signs[idB], signs[credsA[0]] + 1, 'the new passkey answered a get of its own: ' + JSON.stringify(signs));
      const steps = await T('console-move-steps').locator('li').allTextContents();
      const keyB = /setperm ([0-9a-f]{64}) 3/.exec(steps[0])[1];
      assert.notStrictEqual(keyB, keyA);
      const fp = (k) => k.slice(0, 4) + ' ' + k.slice(4, 8) + ' ' + k.slice(8, 12);
      assert.strictEqual(await T('console-move-text').textContent(), 'Move this node\'s admin from key ' + fp(keyA) + ' to key ' + fp(keyB) +
        '? The console takes three steps, up to 11 packets on air. If one fails, the move stops there.');
      assert.strictEqual(await T('console-move-observer').textContent(), 'Observer: E2E Bench (CPH) · SNR 7.5 dB · 36.0 s airtime left');
      assert.deepStrictEqual(steps.slice(1), ['The new key logs in and reads the access list, which must show it as admin.',
        'The new key removes your current key from the access list, waits 5 s for the node to save its list, and reads the list again.']);
      assert.deepStrictEqual([await T('console-move-make').isVisible(), await T('console-move-go').textContent()], [false, 'Move']);
      assert.strictEqual(await noSideways(), false, 'the confirmation at 375');
      if (SHOTS_DIR) {
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-move-ask.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'dark' });
        assert.strictEqual(await noSideways(), false, 'dark');
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-move-ask-dark.png'), fullPage: true });
        await con.emulateMedia({ colorScheme: 'light' });
        await con.setViewportSize({ width: 1280, height: 800 });
        assert.strictEqual(await noSideways(), false, 'at 1280');
        await con.screenshot({ path: path.join(SHOTS_DIR, 'console-1280x800-move-ask.png'), fullPage: true });
        await con.setViewportSize({ width: 375, height: 560 });
      }

      // Move: the old key adds the new one, the new one checks and removes
      // the old by prefix; one thing at a time meanwhile.
      const before = sent.length;
      await T('console-move-go').tap();
      await con.waitForFunction(() => document.getElementById('console-move').getAttribute('data-state') === 'running');
      assert.deepStrictEqual(await con.evaluate(() => ['console-access-go', 'console-move-go', 'console-move-cancel', 'console-lock']
        .map((id) => document.getElementById(id).disabled)), [true, true, true, false], 'no check meanwhile; the keys can still lock');
      // Done: closed when moved, or back at the confirmation with the stop.
      await con.waitForFunction(() => document.getElementById('console-move').getAttribute('data-state') !== 'running', null, { timeout: 40000 });
      assert.strictEqual(await T('console-move-error').textContent(), '', 'the move went through');
      assert.strictEqual(await T('console-move').isVisible(), false);
      // The panel closes at once; the key screen writes the note after its
      // refresh, a round trip later.
      const movedNote = 'Moved: the node\'s access list shows the new key as admin, and your old key is gone from it.';
      await con.waitForFunction((want) => document.getElementById('console-key-note').textContent === want, movedNote, { timeout: 10000 })
        .catch(() => {}); // the assert below says what it read
      assert.strictEqual(await T('console-key-note').textContent(), movedNote);
      assert.deepStrictEqual(sent.slice(before).map((x) => MR.parsePacket(MC.fromHex(x.body.tx)).payloadType), [
        MR.PAYLOAD.PATH, MR.PAYLOAD.TXT_MSG,
        MR.PAYLOAD.PATH, MR.PAYLOAD.ANON_REQ, MR.PAYLOAD.REQ,
        MR.PAYLOAD.TXT_MSG, MR.PAYLOAD.REQ], 'the three steps: 7 packets');
      assert.deepStrictEqual(fake.commands.slice(-2).map((c) => c.slice(2)), ['|setperm ' + keyB + ' 3', '|setperm ' + keyA + ' 0'],
        'the old key added the new one; the new one removed the old by its full key, which CoreScope knows');
      assert.deepStrictEqual(Array.from(fake.acl.keys()), [keyB], 'only the new key is admin on the node');
      assert.strictEqual(await T('console-fingerprint').textContent(), 'Key fingerprint: ' + fp(keyB));
      assert.strictEqual(await T('console-key-status').textContent(), 'Enrolled: an access list of the node showed this key as admin.');
      assert.strictEqual(await T('console-move-open').textContent(), 'Move to another admin passkey…');
      await waitFor('the ingestor stores the new key enrolled and the old one removed', () =>
        keyStatus(keyB) === 'enrolled' && keyStatus(keyA) === 'removed', 20000);
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-moved.png'), fullPage: true });

      // The new admin passkey is lost: locked, and gone from the device.
      await T('console-lock').tap();
      await T('console-unlock').waitFor({ state: 'visible' });
      await auth.remove(idB);
      await T('console-lost').waitFor({ state: 'visible' });
      assert.match(await T('console-setup-hint').textContent(), /^Your account has reported \d+ admin keys for this node\./);
      await T('console-lost').locator('summary').tap();
      assert.deepStrictEqual(await T('console-lost').locator('li').allTextContents(), [
        'Make a new admin passkey here, under "No admin passkey yet?".',
        'Run the setperm command the console shows from the MeshCore app, logged in to the node with its password.',
        'Check access with the new key.',
        'In the access list, tap "Remove…" on the old key. It shows as reported by another admin passkey of this account.',
      ]);
      assert.strictEqual(await noSideways(), false, 'the guide at 375');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-lost.png'), fullPage: true });
      // Its steps: a new passkey, the owner's setperm with the node's
      // password, a check, and "Remove…" on the lost one.
      const keyC = await makeAndEnrol();
      assert.deepStrictEqual(await entries(), [
        keyB.slice(0, 12) + ' · admin · reported by another admin passkey of this account (enrolled), not checked here',
        keyC.slice(0, 12) + ' · admin · your admin key · new since the last list',
      ]);
      await con.locator('#console-access-rows li').nth(0).locator('.console-access-remove').tap();
      await T('console-remove').waitFor({ state: 'visible' });
      assert.match(await T('console-remove-text').textContent(), new RegExp('^Remove ' + keyB.slice(0, 12) + ' from the node\\? The console ' +
        'sends "setperm ' + keyB + ' 0"'));
      await T('console-remove-go').tap();
      await con.waitForFunction(() => document.getElementById('console-remove').getAttribute('data-state') === 'done', null, { timeout: 30000 });
      assert.deepStrictEqual(Array.from(fake.acl.keys()), [keyC], 'the lost passkey\'s key is gone from the node');
      await waitFor('the ingestor stores the lost key removed', () => keyStatus(keyB) === 'removed', 20000);
      await ctx.close();
    });

    await step('a node no observer heard directly, reached through a repeater in between: the console offers that route, and a check and a command go along it', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const g = await playGateway(ctx);
      const { fake, sent } = g;
      // Registered after playGateway's, so these answer: no observer that can
      // send heard Hilltop directly, and the routes call offers E2E Bench
      // through E2E Middle (5a17).
      await ctx.route(origin + '/api/console/nodes/' + hill + '/direct-observers', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ observers: [{ observer_id: hill, observer_name: 'E2E Hilltop', packetCount: 9, avgSnr: 12 }] }) }));
      await ctx.route(origin + '/api/gateway/routes/' + hill, (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ target: hill, routes: [{ observer: OBS.toUpperCase(), observerName: 'E2E Bench', iata: 'CPH', leftMs: 36000, cli: true, snr: 4.5,
          hops: [{ prefix: '5a17', pubkey: '5a17' + '00'.repeat(30), name: 'E2E Middle', evidence: 'list', snr: 6, evidenceAt: 1 }] }] }) }));
      const main = await ctx.newPage();
      watch(main);
      await main.goto(base + '/api/account/config');
      await signInSigned(pageApi(main), owner);
      const con = await ctx.newPage();
      watch(con);
      await addAuthenticator(con);
      await submitHandover(con, hill);
      assert.strictEqual(await ready(con), 'ready');
      // The real server's routes call on the console's listener, with the
      // console's own session (a query string the played route above does
      // not match): an answer, not the public-data proxy's refusal.
      assert.deepStrictEqual(await con.evaluate((pk) => fetch('/api/gateway/routes/' + pk + '?real=1').then(async (r) => {
        const b = await r.json();
        return [r.status, b.target, Array.isArray(b.routes)];
      }), hill), [200, hill, true]);
      const T = (id) => con.locator('[data-testid="' + id + '"]');
      await T('console-setup-more').waitFor({ state: 'visible' });
      if (!(await con.evaluate(() => document.getElementById('console-setup-more').open))) await T('console-setup-more').locator('summary').tap();
      await T('console-setup-go').tap();
      await T('console-create').waitFor({ state: 'visible', timeout: 30000 });
      await T('console-create').tap();
      await T('console-enrol').waitFor({ state: 'visible' });
      const key = /^setperm ([0-9a-f]{64}) 3$/.exec(await T('console-setperm').textContent())[1];
      await con.waitForFunction(() => !document.getElementById('console-access-go').disabled);
      assert.deepStrictEqual(await T('console-access-observer').locator('option').allTextContents(),
        ['E2E Bench (CPH) · via E2E Middle (5a17) · SNR 4.5 dB · 36.0 s airtime left', 'Own route\u2026'],
        'the route through the repeater in between, nothing direct, then the own route');
      await fake.setperm(key, 3);
      await T('console-tab-access').tap();
      await T('console-access-go').tap();
      await con.waitForFunction(() => document.getElementById('console-access').getAttribute('data-state') === 'done', null, { timeout: 30000 });
      const result = await T('console-access-result').textContent();
      assert.match(result, /^Enrolled/, result);
      const along = (from) => sent.slice(from).map((x) => {
        const p = MR.parsePacket(MC.fromHex(x.body.tx));
        return [p.payloadType, p.routeType, p.path.join(' '), p.hashSize, x.body.observer.toLowerCase()];
      });
      assert.deepStrictEqual(along(0), [
        [MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '5a17', 2, OBS], [MR.PAYLOAD.ANON_REQ, MR.ROUTE.DIRECT, '5a17', 2, OBS], [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, '5a17', 2, OBS],
      ], 'PATH, login and list request all DIRECT along [5a17]');
      assert.deepStrictEqual([fake.outPath.pathLenByte, MC.toHex(Uint8Array.from(fake.outPath.path))], [0x41, '5a17'], 'the repeater answers this key through 5a17');
      // The command box: the same route chosen, and its PATH just went, so a command goes alone.
      await T('console-tab-terminal').tap();
      await T('console-cli').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-cli-observer').inputValue(), OBS.toUpperCase() + '~5a17');
      await T('console-cli-text').fill('ver');
      await T('console-cli-go').tap();
      await con.waitForFunction(() => document.querySelectorAll('#console-cli-history li').length === 1, null, { timeout: 40000 });
      assert.strictEqual(await con.locator('#console-cli-history li').first().getAttribute('data-kind'), 'reply');
      assert.deepStrictEqual(along(3), [[MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, '5a17', 2, OBS]], 'the command alone, along [5a17]');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-via-hop.png'), fullPage: true });
      await ctx.close();
    });

    // The gateway lists only the account's own Scouts (contract §9, Q10):
    // with none, or with its own quiet now (own_scouts), the Access tab says
    // which, and offers no observer and no own route.
    for (const [why, ownScouts, line] of [
      ['none', 0, 'MeshView sends only through observers on nodes your account owns, and your account owns none that offers remote access. ' +
        'To use one, link its node to your account on MeshView\u2019s Account page.'],
      ['quiet', 1, 'MeshView sends only through observers on nodes your account owns, and none of yours has reported lately that it offers remote access. ' +
        'Check that it is on and online.'],
    ]) {
      await step('no Scout of its own (' + why + '): the Access tab says so, with no observer and no own route to pick', async () => {
        const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
        await playGateway(ctx);
        // Registered after playGateway's, so this answers.
        await ctx.route(origin + '/api/gateway/observers', (r) => r.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ observers: [], spacing_ms: 0, own_scouts: ownScouts }) }));
        let hopsReads = 0;
        await ctx.route(origin + '/api/gateway/hops/' + hill, (r) => { hopsReads++; return r.fulfill({ status: 404, contentType: 'application/json', body: '{}' }); });
        const main = await ctx.newPage();
        watch(main);
        await main.goto(base + '/api/account/config');
        await signInSigned(pageApi(main), owner);
        const con = await ctx.newPage();
        watch(con);
        await addAuthenticator(con);
        await submitHandover(con, hill);
        assert.strictEqual(await ready(con), 'ready');
        const T = (id) => con.locator('[data-testid="' + id + '"]');
        await T('console-setup-more').waitFor({ state: 'visible' });
        if (!(await con.evaluate(() => document.getElementById('console-setup-more').open))) await T('console-setup-more').locator('summary').tap();
        await T('console-setup-go').tap();
        await T('console-create').waitFor({ state: 'visible', timeout: 30000 });
        await T('console-create').tap();
        await T('console-enrol').waitFor({ state: 'visible' });
        await T('console-tab-access').tap();
        await con.waitForFunction((want) => {
          const n = document.querySelector('[data-testid="console-access-none"]');
          return n && n.textContent === want;
        }, line, { timeout: 15000 });
        assert.strictEqual(await T('console-access-none').isVisible(), true, 'the line hidden');
        assert.deepStrictEqual([await con.$$eval('#console-access-observer option', (os) => os.length), await T('console-access-pick').isHidden(),
          await T('console-access-go').isDisabled(), hopsReads], [0, true, true, 0], 'an observer or an own route offered');
        if (SHOTS_DIR) await T('console-access-none').screenshot({ path: path.join(SHOTS_DIR, 'console-no-own-' + why + '-375.png') });
        await ctx.close();
      });
    }

    await step('no route offered, the owner picks their own route through two repeaters; a check and a command go along it, marked own', async () => {
      const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
      const g = await playGateway(ctx);
      const { fake, sent } = g;
      // Registered after playGateway's, so these answer: no observer that can
      // send heard Hilltop directly, no route offered, and the hops call
      // names E2E Bench hearing E2E Middle (5a17), which hears E2E Far end
      // (77aa), which hears Hilltop.
      await ctx.route(origin + '/api/console/nodes/' + hill + '/direct-observers', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ observers: [{ observer_id: hill, observer_name: 'E2E Hilltop', packetCount: 9, avgSnr: 12 }] }) }));
      await ctx.route(origin + '/api/gateway/routes/' + hill, (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ target: hill, routes: [] }) }));
      let hopsReads = 0;
      await ctx.route(origin + '/api/gateway/hops/' + hill, (r) => {
        hopsReads++;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
          target: hill, maxHops: 2, needsEvidence: false,
          observers: [{ observer: OBS.toUpperCase(), observerName: 'E2E Bench', iata: 'CPH', leftMs: 36000, cli: true, heardTarget: false, snr: null,
            hears: [{ prefix: '5a17', snr: 9 }] }],
          repeaters: [
            { prefix: '5a17', pubkey: '5a17' + '00'.repeat(30), name: 'E2E Middle', lat: null, lon: null, hearsTarget: null },
            { prefix: '77aa', pubkey: '77aa' + '00'.repeat(30), name: 'E2E Far end', lat: null, lon: null,
              hearsTarget: { evidence: 'neighbour_list', snr: 6, evidenceAt: null } },
          ],
          links: [{ a: '5a17', b: '77aa', evidence: 'neighbour_graph', snr: 4, evidenceAt: null }],
        }) });
      });
      const main = await ctx.newPage();
      watch(main);
      await main.goto(base + '/api/account/config');
      await signInSigned(pageApi(main), owner);
      const con = await ctx.newPage();
      watch(con);
      await addAuthenticator(con);
      await submitHandover(con, hill);
      assert.strictEqual(await ready(con), 'ready');
      const T = (id) => con.locator('[data-testid="' + id + '"]');
      const choice = (prefix) => con.locator('[data-testid="own-route-choice"][data-prefix="' + prefix + '"]');
      await T('console-setup-more').waitFor({ state: 'visible' });
      if (!(await con.evaluate(() => document.getElementById('console-setup-more').open))) await T('console-setup-more').locator('summary').tap();
      await T('console-setup-go').tap();
      await T('console-create').waitFor({ state: 'visible', timeout: 30000 });
      await T('console-create').tap();
      await T('console-enrol').waitFor({ state: 'visible' });
      const key = /^setperm ([0-9a-f]{64}) 3$/.exec(await T('console-setperm').textContent())[1];
      await T('console-tab-access').tap();
      await con.waitForFunction(() => document.querySelectorAll('#console-access-observer option').length === 2);
      assert.deepStrictEqual(await con.$$eval('#console-access-observer option', (os) => os.map((o) => [o.value, o.textContent, o.disabled])),
        [['', 'No route offered', true], ['own', 'Own route\u2026', false]]);
      assert.strictEqual(await T('console-access-none').textContent(),
        'No observer that can send heard this repeater lately, directly or through a repeater in between. You can still pick your own route.');
      assert.deepStrictEqual([await T('console-access-go').isDisabled(), await T('console-access-own').isHidden(), hopsReads], [true, true, 0],
        'nothing to check through, the own route not opened by itself');
      await T('console-access-observer').selectOption('own');
      await choice('5a17').waitFor({ state: 'visible', timeout: 10000 });
      assert.strictEqual(hopsReads, 1, 'one hops read, at the pick');
      // An own route needs no evidence where gateway.ownRouteNeedsEvidence
      // is off: directly from E2E Bench it can be
      // checked already.
      await con.waitForFunction(() => !document.getElementById('console-access-go').disabled);
      await choice('5a17').tap();
      await choice('77aa').waitFor({ state: 'visible', timeout: 10000 });
      await choice('77aa').tap();
      await T('own-route-full').waitFor({ state: 'visible', timeout: 10000 });
      await con.waitForFunction(() => !document.getElementById('console-access-go').disabled);
      const small = await con.$$eval('#console-access-own button, #console-access-own select, #console-access-own input',
        (els) => els.filter((e) => e.offsetParent !== null && e.getBoundingClientRect().height < 44).map((e) => e.textContent || e.tagName));
      assert.deepStrictEqual(small, [], 'every control in the picker at least 44 px tall');
      assert.strictEqual(await con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, 'no sideways scroll');
      if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, 'console-375x560-own-route.png'), fullPage: true });
      await fake.setperm(key, 3);
      await T('console-access-go').tap();
      await con.waitForFunction(() => document.getElementById('console-access').getAttribute('data-state') === 'done', null, { timeout: 30000 });
      const result = await T('console-access-result').textContent();
      assert.match(result, /^Enrolled/, result);
      const along = (from) => sent.slice(from).map((x) => {
        const p = MR.parsePacket(MC.fromHex(x.body.tx));
        return [p.payloadType, p.routeType, p.path.join(' '), p.hashSize, x.body.observer.toLowerCase(), x.body.own];
      });
      assert.deepStrictEqual(along(0), [
        [MR.PAYLOAD.PATH, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBS, true], [MR.PAYLOAD.ANON_REQ, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBS, true],
        [MR.PAYLOAD.REQ, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBS, true],
      ], 'PATH, login and list request all DIRECT along [5a17 77aa], marked own');
      assert.deepStrictEqual([fake.outPath.pathLenByte, MC.toHex(Uint8Array.from(fake.outPath.path))], [0x42, '77aa5a17'],
        'the repeater answers this key back through 77aa, then 5a17');
      // The command box: the own route chosen, its PATH just sent, so a command goes alone.
      await T('console-tab-terminal').tap();
      await T('console-cli').waitFor({ state: 'visible' });
      assert.strictEqual(await T('console-cli-observer').inputValue(), 'own');
      assert.strictEqual(await T('console-cli-observer').locator('option:checked').textContent(),
        'E2E Bench (CPH) · your own route via 5a17 → 77aa · 36.0 s airtime left');
      await T('console-cli-text').fill('ver');
      await T('console-cli-go').tap();
      await con.waitForFunction(() => document.querySelectorAll('#console-cli-history li').length === 1, null, { timeout: 40000 });
      assert.strictEqual(await con.locator('#console-cli-history li').first().getAttribute('data-kind'), 'reply');
      assert.deepStrictEqual(along(3), [[MR.PAYLOAD.TXT_MSG, MR.ROUTE.DIRECT, '5a17 77aa', 2, OBS, true]], 'the command alone, along [5a17 77aa], marked own');
      await ctx.close();
    });

    await step('a passkey store with no PRF result (as Bitwarden today): the line above the button, and the refusal of make and of unlock in view, at 375x560, 360x640 and 1280x800', async () => {
      const noPrf = require('./admin-console/enrol.js').errorText({ code: 'no_prf' });
      for (const v of [{ w: 375, h: 560 }, { w: 360, h: 640 }, { w: 1280, h: 800 }]) {
        const phone = v.w < 500;
        const c = await browser.newContext({ viewport: { width: v.w, height: v.h }, hasTouch: phone, isMobile: phone });
        const main = await c.newPage();
        watch(main);
        await main.goto(base + '/api/account/config');
        await signInSigned(pageApi(main), owner);
        const con = await c.newPage();
        watch(con);
        const auth = await addAuthenticator(con, { prf: false });
        await submitHandover(con, valley);
        assert.strictEqual(await ready(con), 'ready');
        const T = (id) => con.locator('[data-testid="' + id + '"]');
        const press = (l) => (phone ? l.tap() : l.click());
        await T('console-setup-more').waitFor({ state: 'visible' });
        if (!(await T('console-setup-more').evaluate((d) => d.open))) await press(T('console-setup-more').locator('summary'));
        await T('console-setup-store').waitFor({ state: 'visible' });
        assert.match(await T('console-setup-store').textContent(), /^Bitwarden's passkeys cannot make admin keys yet: they give no PRF result\. /);
        // Wholly on screen: across and down, as the page stands (the test
        // scrolls nothing before it looks). Layout is in fractions of a
        // pixel: a box scrolled to the bottom edge can end 0.4 px past it.
        const inView = (id) => con.evaluate((i) => {
          const r = document.getElementById(i).getBoundingClientRect();
          return r.width > 0 && r.left >= 0 && r.right <= document.documentElement.clientWidth &&
            r.top >= -1 && r.bottom <= window.innerHeight + 1;
        }, id);
        await T('console-setup-go').scrollIntoViewIfNeeded();
        assert.strictEqual(await inView('console-setup-store'), true, 'the line is on screen with the button at ' + v.w + 'x' + v.h);
        if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, `console-${v.w}x${v.h}-setup-store.png`) });
        await press(T('console-setup-go'));
        await con.waitForFunction(() => !document.getElementById('console-key-error').hidden, null, { timeout: 30000 });
        assert.strictEqual(await T('console-key-error').textContent(), noPrf);
        await con.waitForFunction(() => {
          const r = document.getElementById('console-key-error').getBoundingClientRect();
          return r.top >= -1 && r.bottom <= window.innerHeight + 1;
        }, null, { timeout: 5000 }).catch(() => {});
        assert.strictEqual(await inView('console-key-error'), true, 'the refusal of make is on screen at ' + v.w + 'x' + v.h);
        assert.strictEqual(await con.getAttribute('#console-admin', 'data-keys'), 'locked', 'nothing unlocked');
        assert.strictEqual(await T('console-setup-go').isDisabled(), false, 'the button works again, to try another store');
        const sideways = await con.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
        assert.strictEqual(sideways, false, 'sideways scroll at ' + v.w);
        if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, `console-${v.w}x${v.h}-no-prf.png`) });
        // Unlock with a passkey this store keeps: the same refusal, under
        // both cards. The console asked the store to forget the refused one
        // (Chrome's does); one it keeps anyway, as Bitwarden may, is put
        // straight into the store.
        await auth.add(await con.evaluate(() => location.hostname));
        await con.evaluate(() => window.scrollTo(0, 0));
        await press(T('console-unlock-go'));
        await con.waitForFunction((t) => {
          const e = document.getElementById('console-key-error');
          return !e.hidden && e.textContent === t;
        }, noPrf, { timeout: 30000 });
        await con.waitForFunction(() => {
          const r = document.getElementById('console-key-error').getBoundingClientRect();
          return r.top >= -1 && r.bottom <= window.innerHeight + 1;
        }, null, { timeout: 5000 }).catch(() => {});
        assert.strictEqual(await inView('console-key-error'), true, 'the refusal of unlock is on screen at ' + v.w + 'x' + v.h);
        assert.strictEqual(await con.getAttribute('#console-admin', 'data-keys'), 'locked', 'nothing unlocked');
        if (SHOTS_DIR) await con.screenshot({ path: path.join(SHOTS_DIR, `console-${v.w}x${v.h}-no-prf-unlock.png`) });
        await c.close();
      }
    });
    await step('375x560 light and dark, and 1280x800: the mark is visible and nothing scrolls sideways', async () => {
      for (const v of [{ w: 375, h: 560, scheme: 'light' }, { w: 375, h: 560, scheme: 'dark' }, { w: 1280, h: 800, scheme: 'light' }]) {
        const c = await browser.newContext({ viewport: { width: v.w, height: v.h }, colorScheme: v.scheme, hasTouch: v.w < 500, isMobile: v.w < 500 });
        const p = await c.newPage();
        watch(p);
        await p.goto(origin + '/');
        assert.strictEqual(await ready(p), 'ready');
        assert.ok(await p.locator('[data-testid="console-mark"]').isVisible(), 'mark visible');
        const sideways = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
        assert.strictEqual(sideways, false, 'sideways scroll at ' + v.w);
        if (SHOTS_DIR) await p.screenshot({ path: path.join(SHOTS_DIR, `console-${v.w}x${v.h}-${v.scheme}.png`) });
        await c.close();
      }
      const normal = cspErrors.filter((t) => !/TrustedHTML|TrustedScript|trusted-types|Trusted Type/i.test(t));
      assert.deepStrictEqual(normal, [], 'console errors');
      assert.deepStrictEqual(pageErrors, [], 'page errors');
    });
    await ctx.close();
  } finally {
    await browser.close();
    await procs.stopAll();
    if (broker && broker.close) await broker.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(NAME + ': FAIL — ' + ((e && e.stack) || e)); process.exit(1); });
