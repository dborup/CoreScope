/* tests/e2e-1326-meshguide.js — the Go server of the #1326 suggestion
 * E2E suites (M4 Channels, M5 Home): a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with meshguideChatsPath
 * pointing at a copy of test-fixtures/channels-meshguide/chats.json, and two
 * seeded GRP_TXT messages: one the ingestor "decoded" as #dk-fyn, and one
 * undecoded whose 2-byte MAC verifies with the key of #dk-sjaelland.
 * Nothing leaves the machine. Ports come from tests/e2e-1055-live.js
 * (E2E_PORT_BASE, which each suite sets before it loads this file).
 */
'use strict';

const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { requiredFile, freePort, delay } = require('./e2e-1055-live');

const ROOT = path.join(__dirname, '..');
const CHATS = path.join(ROOT, 'test-fixtures/channels-meshguide/chats.json');

// The key the firmware derives from a public #name, and its hash byte.
function deriveKey(name) { return crypto.createHash('sha256').update(name).digest().subarray(0, 16); }
function hashByte(key) { return crypto.createHash('sha256').update(key).digest()[0]; }
// An undecoded GRP_TXT for name: random ciphertext, MAC = HMAC-SHA256 over
// it with the key padded to 32 bytes, first 2 bytes (Utils::MACThenDecrypt).
function macMessage(name) {
  const key = deriveKey(name);
  const ct = crypto.randomBytes(32);
  const secret = Buffer.concat([key, Buffer.alloc(16)]);
  const mac = crypto.createHmac('sha256', secret).update(ct).digest().subarray(0, 2);
  const h = hashByte(key).toString(16).padStart(2, '0');
  return { h, json: JSON.stringify({ type: 'GRP_TXT', channelHash: parseInt(h, 16), channelHashHex: h,
    decryptionStatus: 'no_key', mac: mac.toString('hex'), encryptedData: ct.toString('hex') }) };
}

function txSQL(rawTail, decodedJSON, channelHash) {
  return `
INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, payload_version, decoded_json, channel_hash)
  VALUES ('1500${rawTail}', lower(hex(randomblob(8))), strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 hour'), 1, 5, 0,
          '${decodedJSON.replace(/'/g, "''")}', '${channelHash}');
INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, score, path_json, timestamp)
  VALUES (last_insert_rowid(), 1, 'rx', 6.5, -93, 0, '[]', CAST(strftime('%s','now','-1 hour') AS INTEGER));`;
}

function seedSQL() {
  const m = macMessage('#dk-sjaelland');
  return txSQL('13260001aabbccdd' + crypto.randomBytes(8).toString('hex'),
    JSON.stringify({ type: 'CHAN', channel: '#dk-fyn', text: 'e2e 1326 hej', sender: 'E2E 1326' }), '#dk-fyn') +
    txSQL('13260002' + m.h + crypto.randomBytes(16).toString('hex'), m.json, 'enc_' + m.h.toUpperCase());
}

function sqlite(db, sql) {
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db], { input: sql, stdio: ['pipe', 'pipe', 'pipe'] });
}

async function startServer(serverBin, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  sqlite(db, seedSQL());
  const chats = path.join(dir, 'chats.json');
  fs.copyFileSync(CHATS, chats);
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(chats, old, old); // older than the 5 s settle time
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, meshguideChatsPath: 'chats.json' }));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { CORESCOPE_INGESTOR_STATS: path.join(dir, 'ingestor-stats.json') }) });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/config/client', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

// Waits for the usage pass to have counted both seeded messages.
async function waitUsage(base) {
  let last = null;
  for (let n = 0; n < 900; n++) {
    const body = await (await fetch(base + '/api/known-channels')).json();
    last = body;
    const by = Object.fromEntries((body.entries || []).map(e => [e.channel, e]));
    const fyn = by['#dk-fyn'], sjl = by['#dk-sjaelland'];
    if (fyn && fyn.usage && fyn.usage.decoded >= 1 && sjl && sjl.usage && sjl.usage.macVerified >= 1) return body;
    await delay(100);
  }
  throw new Error('usage never counted: ' + JSON.stringify(last && last.meshguide));
}

module.exports = { deriveKey, hashByte, macMessage, startServer, waitUsage };
