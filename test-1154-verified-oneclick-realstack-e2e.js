'use strict';
// #1154 M4. No routes. The simulated radio publishes two signed flood
// adverts through the loopback broker to the real ingestor.
const { advertHex } = require('./tests/e2e-signed-advert');
const { testKey } = require('./tests/e2e-fake-signer');
const { radioPage, PW, id } = require('./tests/e2e-verified-link');
const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { startFakeBroker, portFrom, createProcesses, waitFor } = require('./tests/e2e-real-stack');
const { COMPANION_SIGNIN, seedAccount, signInSigned } = require('./tests/e2e-account-signin');

const ROOT = __dirname;
const SERVER_BIN = path.resolve(process.env.CORESCOPE_SERVER_BIN || path.join(ROOT, 'corescope-server'));
const INGESTOR_BIN = path.resolve(process.env.CORESCOPE_INGESTOR_BIN || path.join(ROOT, 'corescope-ingestor'));
const FIXTURE_DB = path.resolve(process.env.FIXTURE_DB || path.join(ROOT, 'test-fixtures', 'e2e-fixture.db'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const API_KEY = crypto.randomBytes(32).toString('hex');
const NAME = 'test-1154-verified-oneclick-realstack-e2e.js';
const rep = testKey(204), owner = testKey(205);
const original = 'Hilltop';
const pk = rep.pubHex;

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corescope-1154-verified-e2e-'));
  const procs = createProcesses(dir);
  const broker = await startFakeBroker();
  const port = await portFrom(18810);
  const base = 'http://localhost:' + port;
  const db = path.join(dir, 'meshcore.db');
  fs.copyFileSync(FIXTURE_DB, db);
  const cfg = { apiKey: API_KEY, accounts: { enabled: true, oneClickVerified: { enabled: true, waitSeconds: 60 },
    companionSignIn: COMPANION_SIGNIN }, branding: { publicBaseUrl: base } };
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  fs.writeFileSync(path.join(serverDir, 'config.json'), JSON.stringify(cfg));
  const ingestorConfig = path.join(dir, 'ingestor.json');
  fs.writeFileSync(ingestorConfig, JSON.stringify(Object.assign({ dbPath: db,
    mqttSources: [{ name: 'e2e', broker: 'mqtt://127.0.0.1:' + broker.port, topics: ['meshcore/#'], connectTimeoutSec: 5 }] }, cfg)));

  let passed = false;
  try {
    const ingestor = procs.start('ingestor', INGESTOR_BIN, ['-config', ingestorConfig]);
    await waitFor('ingestor MQTT subscription', () => {
      if (ingestor.exitCode !== null) throw new Error('ingestor exited: see ' + ingestor.logFile);
      return procs.logHas(ingestor, /MQTT \[e2e\] subscribed/);
    }, 60000);
    const sql = (s) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, s], { encoding: 'utf8' }).trim();
    const now = new Date().toISOString();
    for (const [key, name, role] of [[owner.pubHex, 'Test owner', 'companion'], [pk, original, 'repeater']]) {
      sql(`INSERT INTO nodes (public_key, name, role, last_seen, first_seen, advert_count) VALUES ('${key}', '${name}', '${role}', '${now}', '${now}', 1)`);
    }
    const aid = seedAccount(sql, owner.pubHex);
    sql(`INSERT INTO account_my_nodes (account_id, pubkey, name_hint, added_at) VALUES ('${aid}', '${pk}', NULL, ${Date.now()})`);
    const server = procs.start('server', SERVER_BIN, ['-port', String(port), '-db', db, '-public', PUBLIC_DIR, '-config-dir', serverDir]);
    await waitFor('server health', async () => {
      if (server.exitCode !== null) throw new Error('server exited: see ' + server.logFile);
      return (await fetch(base + '/api/healthz')).ok;
    }, 60000);
    await waitFor('accounts available (session key)', async () => (await (await fetch(base + '/api/account/config')).json()).available, 30000);
    let ts = Math.floor(Date.now() / 1000);
    const adverts = [];
    function onAdvert(name) {
      const raw = advertHex({ pub: Buffer.from(pk, 'hex'), privateKey: rep.priv }, ++ts, 55.71, 12.51, name);
      adverts.push(name);
      assert.ok(broker.publish('meshcore/DK/e2eobs/packets', JSON.stringify({ raw, origin: 'E2E Observer' })) > 0);
    }
    const { ctx, page, errors, start, tap, leaks } = await radioPage(browser, {
      viewport: { width: 375, height: 560 }, theme: 'light', nodeKey: pk, onAdvert });
    const api = (method, p, body) => page.evaluate(async ([m, u, b]) => {
      const r = await fetch('/api' + u, { method: m, credentials: 'same-origin', headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, [method, p, body]);
    await page.goto(base + '/#/account?tab=links', { waitUntil: 'domcontentloaded' });
    await signInSigned(api, { pk: owner.pubHex, privateKey: owner.priv });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(id('oneclick-password'));
    await start('serial');
    await page.waitForSelector(id('oneclick-done'), { timeout: 95000 });
    assert.match(await page.textContent(id('oneclick-status')), /Verified owner/);
    const status = await page.evaluate(() => window.__radio.state.nodeName);
    assert.strictEqual(status, original);
    assert.strictEqual(adverts.length, 2);
    assert.match(adverts[0], /^Hilltop [A-Z0-9]{6}$/);
    assert.strictEqual(adverts[1], original);
    await tap(id('oneclick-done'));
    await page.waitForSelector(id('owner-card'));
    await waitFor('restored name and verified link', async () => {
      const link = (await api('GET', '/account')).body.links.find(l => l.pubkey === pk);
      return link && link.tier === 'verified' && link.method === 'manual' && link.name === original && !link.nameCarriesCode;
    }, 30000);
    await page.goto(base + '/#/nodes/' + pk);
    await page.waitForFunction(n => document.querySelector('.node-detail-name')?.textContent.trim() === n, original);
    assert.ok(!(await leaks()).includes(PW));
    assert.deepStrictEqual(errors, []);
    await ctx.close();
    passed = true;
    console.log('PASS verified by signed advert, method manual, original name restored on the node page');
  } finally {
    await browser.close().catch(() => {});
    await procs.stopAll();
    broker.close();
    if (passed) fs.rmSync(dir, { recursive: true, force: true });
    else console.error('logs kept in ' + dir);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
