#!/usr/bin/env node
'use strict';
// e2e-fixture-age-audit.js — which E2E suites depend on the fixture's age (#1614).
//
// CI freshens the fixture's times to now once, when an E2E job starts, and
// a shard's suites then run for up to an hour on that one server. A suite
// that needs packets from the last hour (or the last few hours) of the
// fixture passes early in the shard and fails late in it.
//
//   node scripts/e2e-fixture-age-audit.js --list [--wide]
//     Suites in scripts/e2e-shards.json whose source asks for a time window
//     or a replay (timeWindow=, Rewind, hours=, since=). --wide adds the
//     suites that open #/packets or #/live, which show a default window.
//
//   node scripts/e2e-fixture-age-audit.js --run [--ages 0,60,150]
//       [--suites a.js,b.js | --wide] [--parallel 3] [--port-base 17400]
//       [--bin-dir DIR] [--out DIR]
//     Per age: a copy of the fixture prepared as CI does
//     (scripts/prepare-e2e-fixture.sh) with its times moved back that many
//     minutes, a server on it, and the suites one after another against it
//     with their manifest environment. Ages run side by side (--parallel),
//     each on its own port; one suite never runs twice at once. Each age
//     runs in a tree of links to this checkout whose
//     test-fixtures/e2e-fixture.db is that age's copy, so suites that start
//     their own server on "the CI fixture" see the same age. The binaries
//     (corescope-server, -migrate, -ingestor) come from --bin-dir (default:
//     the checkout). Prints suite × age and writes <out>/summary.json; the
//     age column is the fixture's age when the suite started.
//     Exits 1 if any run failed.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readManifest } = require('./ci/e2e-manifest');
const { suiteEnv } = require('./run-e2e-shard');

const AGE_PATTERNS = [/timeWindow=/, /Rewind/, /hours=/, /since=/];
const WIDE_PATTERNS = [/#\/(packets|live)\b/];
const BINARIES = ['corescope-server', 'corescope-migrate', 'corescope-ingestor'];

// Suites (manifest order, exclusions left out) whose source matches one of
// the patterns, each with the matching lines. read(file) -> source text.
function findSuspects(manifest, read, opts) {
  const patterns = AGE_PATTERNS.concat(opts && opts.wide ? WIDE_PATTERNS : []);
  const excluded = new Set((manifest.exclusions || []).map((e) => e.file));
  const out = [];
  for (const suite of manifest.suites) {
    if (excluded.has(suite.file)) continue;
    const lines = read(suite.file).split('\n');
    const matches = [];
    lines.forEach((text, i) => {
      const hit = patterns.find((re) => re.test(text));
      if (hit) matches.push({ line: i + 1, pattern: hit.source, text: text.trim() });
    });
    if (matches.length) out.push({ file: suite.file, matches });
  }
  return out;
}

function parseArgs(argv) {
  const opts = { mode: null, ages: [0, 60, 150], suites: null, wide: false, parallel: 3, portBase: 17400, binDir: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(a + ' needs a value');
      return argv[++i];
    };
    if (a === '--list' || a === '--run') opts.mode = a.slice(2);
    else if (a === '--wide') opts.wide = true;
    else if (a === '--ages') opts.ages = val().split(',').map((s) => {
      if (!/^\d+$/.test(s)) throw new Error('--ages takes whole minutes, got ' + s);
      return Number(s);
    });
    else if (a === '--suites') opts.suites = val().split(',').filter(Boolean);
    else if (a === '--parallel') opts.parallel = Math.max(1, Number(val()) || 1);
    else if (a === '--port-base') opts.portBase = Number(val());
    else if (a === '--bin-dir') opts.binDir = path.resolve(val());
    else if (a === '--out') opts.out = path.resolve(val());
    else throw new Error('unknown argument ' + a);
  }
  if (!opts.mode) throw new Error('pass --list or --run');
  if (!(opts.portBase >= 1024 && opts.portBase + opts.ages.length <= 65535)) throw new Error('bad --port-base');
  return opts;
}

// A directory of links to every top-level entry of root, except
// test-fixtures (a directory of links whose e2e-fixture.db is `db`) and the
// binaries (links into binDir). node_modules comes from wherever root's
// require finds playwright, as the suites' own lookup would.
function buildTree(root, tree, db, binDir) {
  fs.mkdirSync(path.join(tree, 'test-fixtures'), { recursive: true });
  for (const name of fs.readdirSync(root)) {
    if (name === 'test-fixtures' || BINARIES.includes(name) || name.startsWith('.ci-e2e')) continue;
    fs.symlinkSync(path.join(root, name), path.join(tree, name));
  }
  for (const name of fs.readdirSync(path.join(root, 'test-fixtures'))) {
    if (name === 'e2e-fixture.db') continue;
    fs.symlinkSync(path.join(root, 'test-fixtures', name), path.join(tree, 'test-fixtures', name));
  }
  fs.copyFileSync(path.join(root, 'test-fixtures', 'e2e-fixture.db'), db);
  for (const bin of BINARIES) {
    const src = path.join(binDir, bin);
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(tree, bin));
  }
  if (!fs.existsSync(path.join(tree, 'node_modules'))) {
    const pw = require.resolve('playwright', { paths: [root] });
    const nm = pw.slice(0, pw.lastIndexOf(path.sep + 'node_modules' + path.sep) + 13);
    fs.symlinkSync(nm, path.join(tree, 'node_modules'));
  }
}

function run(cmd, args, options, log) {
  return new Promise((resolve) => {
    const fd = fs.openSync(log, 'a');
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', fd, fd] });
    child.once('error', (err) => { fs.closeSync(fd); resolve({ code: 1, error: err.message }); });
    child.once('close', (code, signal) => { fs.closeSync(fd); resolve({ code: signal ? 1 : code, signal }); });
  });
}

async function waitHealthy(base, child, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child.exitCode !== null) return false;
    try { if ((await fetch(base + '/api/healthz')).ok) return true; } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// One promise chain per suite file: the same suite never runs for two ages
// at once (a suite that starts its own server may use a fixed port).
const suiteLocks = new Map();
function withSuiteLock(file, fn) {
  const prev = suiteLocks.get(file) || Promise.resolve();
  const next = prev.then(fn, fn);
  suiteLocks.set(file, next.catch(() => {}));
  return next;
}

async function runAge(ctx, age, port) {
  const dir = path.join(ctx.out, 'age-' + age);
  const tree = path.join(dir, 'tree');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(tree, 'test-fixtures', 'e2e-fixture.db');
  buildTree(ctx.root, tree, db, ctx.binDir);
  const prep = await run('bash', [path.join(ctx.root, 'scripts/prepare-e2e-fixture.sh'), db, String(age)],
    { cwd: tree, env: { ...process.env, CORESCOPE_MIGRATE_BIN: path.join(ctx.binDir, 'corescope-migrate') } }, path.join(dir, 'prepare.log'));
  if (prep.code !== 0) throw new Error('age ' + age + ': fixture preparation failed, see ' + path.join(dir, 'prepare.log'));
  const preparedAt = Date.now() - age * 60000;
  const base = 'http://localhost:' + port;
  const fd = fs.openSync(path.join(dir, 'server.log'), 'a');
  const server = spawn(path.join(ctx.binDir, 'corescope-server'), ['-port', String(port), '-db', db, '-public', 'public'],
    { cwd: tree, env: { ...process.env, CORESCOPE_INGESTOR_STATS: path.join(dir, 'no-ingestor-stats.json') }, stdio: ['ignore', fd, fd] });
  ctx.servers.add(server);
  const results = [];
  try {
    if (!(await waitHealthy(base, server, 60000))) throw new Error('age ' + age + ': server on ' + port + ' did not start, see server.log');
    const env = { ...process.env, BASE_URL: base, E2E_PORT: String(port), RUNNER_TEMP: dir };
    for (const suite of ctx.suites) {
      await withSuiteLock(suite.file, async () => {
        const log = path.join(dir, suite.file.replace(/\.js$/, '.log'));
        const started = Date.now();
        if (suite.setup) await run('bash', ['scripts/ci/prepare-e2e-leaflet.sh'], { cwd: tree, env }, log);
        const leaflet = suite.setup ? path.join(dir, 'corescope-315-leaflet') : undefined;
        const r = await run(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', suite.file],
          { cwd: tree, env: suiteEnv(suite, env, leaflet) }, log);
        const row = { file: suite.file, age, ageAtStartMin: Math.round((started - preparedAt) / 60000), code: r.code, seconds: Math.round((Date.now() - started) / 100) / 10, log };
        results.push(row);
        console.log((r.code === 0 ? '  ✅ ' : '  ❌ ') + 'age ' + row.ageAtStartMin + ' min  ' + suite.file + '  (' + row.seconds + ' s)');
      });
    }
  } finally {
    server.kill('SIGTERM');
    await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)));
    ctx.servers.delete(server);
    fs.closeSync(fd);
  }
  return results;
}

async function runAudit(opts, root) {
  const { manifest } = readManifest(path.join(root, 'scripts/e2e-shards.json'), root);
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const files = opts.suites || findSuspects(manifest, read, opts).map((s) => s.file);
  const byFile = new Map(manifest.suites.map((s) => [s.file, s]));
  const suites = files.map((f) => {
    if (!byFile.has(f)) throw new Error('not in scripts/e2e-shards.json: ' + f);
    return byFile.get(f);
  });
  const ctx = { root, suites, binDir: opts.binDir || root, out: opts.out || path.join(root, '.ci-e2e', 'fixture-age'), servers: new Set() };
  fs.mkdirSync(ctx.out, { recursive: true });
  const stop = () => { for (const s of ctx.servers) s.kill('SIGTERM'); process.exit(130); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log('Fixture-age audit: ' + suites.length + ' suite(s) at ages ' + opts.ages.join(', ') + ' min → ' + ctx.out);
  const queue = opts.ages.map((age, i) => () => runAge(ctx, age, opts.portBase + i));
  const all = [];
  const workers = Array.from({ length: Math.min(opts.parallel, queue.length) }, async () => {
    while (queue.length) all.push(...(await queue.shift()()));
  });
  await Promise.all(workers);
  const table = suites.map((s) => {
    const cells = opts.ages.map((age) => {
      const r = all.find((x) => x.file === s.file && x.age === age);
      return r ? (r.code === 0 ? 'pass' : 'FAIL') + ' @' + r.ageAtStartMin : '-';
    });
    return [s.file].concat(cells);
  });
  console.log('\n' + ['suite'].concat(opts.ages.map((a) => 'age ' + a)).join(' | '));
  for (const row of table) console.log(row.join(' | '));
  fs.writeFileSync(path.join(ctx.out, 'summary.json'), JSON.stringify({ ages: opts.ages, results: all }, null, 2) + '\n');
  return all.every((r) => r.code === 0);
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === 'list') {
    const { manifest } = readManifest(path.join(root, 'scripts/e2e-shards.json'), root);
    const found = findSuspects(manifest, (f) => fs.readFileSync(path.join(root, f), 'utf8'), opts);
    for (const s of found) {
      console.log(s.file);
      for (const m of s.matches.slice(0, 3)) console.log('    ' + m.line + ': ' + m.text.slice(0, 120));
    }
    console.log(found.length + ' suite(s)');
    return;
  }
  process.exitCode = (await runAudit(opts, root)) ? 0 : 1;
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exit(2); });
}

module.exports = { AGE_PATTERNS, WIDE_PATTERNS, findSuspects, parseArgs, buildTree };
