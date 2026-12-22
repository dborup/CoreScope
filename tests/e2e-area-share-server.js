'use strict';
/* Shared by the #1030 area-share E2E suites (M2 card, M4 postnummer) and
 * the #1038 M4 growth card suite: a
 * real Go server of their own on a migrated copy of the E2E fixture with
 * share.areas.enabled set, and the crawler-side helpers. Nothing leaves the
 * machine. */

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CRAWLER = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function requiredFile(variable) {
  assert(process.env[variable], variable + ' is required; see the test header');
  const file = path.resolve(process.env[variable]);
  assert(fs.statSync(file).isFile(), file + ' must be a file');
  return file;
}

// freePort is the first port from E2E_PORT_BASE (default base) up that can
// be bound: other suites and servers may run on this machine.
async function freePort(base) {
  base = Number(process.env.E2E_PORT_BASE || base || 13900);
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

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await ended;
  clearTimeout(timer);
}

// startServer runs serverBin in dir with share.areas.enabled = shareOn;
// share adds other share blocks (#1038 M4: { growth: { enabled: true } });
// seed, when given, is SQL files (paths from the repo root) applied in order
// to the migrated copy (#1038 M6), as tests/e2e-1055-live.js does.
// extra (#1460): more top-level config sections, such as growth.events.
async function startServer(serverBin, dir, shareOn, portBase, share, seed, extra) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  for (const f of [].concat(seed || [])) {
    execFileSync('sqlite3', ['-cmd', '.timeout 5000', db],
      { input: fs.readFileSync(path.join(ROOT, f)), stdio: ['pipe', 'pipe', 'pipe'] });
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(Object.assign({
    mqtt: { brokers: [] },
    share: Object.assign({ areas: { enabled: shareOn } }, share || {}),
  }, extra || {})));
  const port = await freePort(portBase);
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
  throw new Error('server startup timed out: ' + log);
}

function meta(html, key) {
  const re = new RegExp('<meta (?:property|name)="' + key.replace(/[.:]/g, '\\$&') + '" content="([^"<>]*)">', 'g');
  const all = [...html.matchAll(re)];
  assert.equal(all.length, 1, 'exactly one ' + key + ' tag');
  return all[0][1].replace(/&amp;/g, '&');
}

async function crawl(url) {
  const r = await fetch(url, { headers: { 'User-Agent': CRAWLER } });
  return { status: r.status, html: await r.text() };
}

module.exports = { requiredFile, freePort, stop, startServer, meta, crawl };
