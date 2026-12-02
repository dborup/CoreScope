'use strict';
/**
 * A Go server for the #1055 Live E2E suites, on a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB, a copy already prepared
 * as in CI) seeded with test-fixtures/seed-1055-live-dagi-nodes.sql (two
 * nodes in Aarhus kommune 0751, one in København, one in Odense) and the
 * given test areas. Needs CORESCOPE_SERVER_BIN and CORESCOPE_MIGRATE_BIN.
 * Ports from E2E_PORT_BASE (default 13900). Nothing leaves the machine.
 */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function requiredFile(variable) {
  assert(process.env[variable], variable + ' is required; see the test header');
  const file = path.resolve(process.env[variable]);
  assert(fs.statSync(file).isFile(), file + ' must be a file');
  return file;
}

async function freePort() {
  const base = Number(process.env.E2E_PORT_BASE || 13900);
  for (let port = base; port < base + 200; port++) {
    const ok = await new Promise(resolve => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port from ' + base);
}

async function stop(server) {
  const child = server && server.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await ended;
  clearTimeout(timer);
}

/** Starts the server in `dir` with `areas` as config.areas:
 *  { child, base, log() }. */
async function startServer(dir, areas) {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', db],
    { input: fs.readFileSync(path.join(ROOT, 'test-fixtures/seed-1055-live-dagi-nodes.sql')), stdio: ['pipe', 'pipe', 'pipe'] });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ mqtt: { brokers: [] }, areas: areas || {} }));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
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
  await stop({ child });
  throw new Error('server startup timed out: ' + log);
}

module.exports = { startServer, stop };
