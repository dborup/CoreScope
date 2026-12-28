#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { PARTS, CORE_SUITE, readManifest, partSuites, partPort, expectedRuns, runContext } = require('./ci/e2e-manifest');

// #1727: a suite whose own node process grows past this (resident memory; its
// browsers and servers are not counted) is stopped, so one runaway suite
// cannot take the runner and its neighbours with it. A failing assert.*equal
// on a Playwright handle grows the test process by hundreds of MB a second
// outside the V8 heap, where --max-old-space-size does not reach. 4096 MB is about V8's own heap
// ceiling, far above what a suite uses.
const DEFAULT_RSS_LIMIT_MB = 4096;
const RSS_POLL_MS = 250;

function rssLimitBytes(env) {
  const raw = env.E2E_SUITE_RSS_LIMIT_MB;
  if (raw === undefined || raw === '') return DEFAULT_RSS_LIMIT_MB * 2 ** 20;
  const mb = Number(raw);
  assert.ok(raw.trim() !== '' && Number.isFinite(mb) && mb > 0, `E2E_SUITE_RSS_LIMIT_MB must be a positive number of MB, got ${JSON.stringify(raw)}`);
  return mb * 2 ** 20;
}

// Resident memory of one process from /proc (Linux); null where unavailable.
function readRssBytes(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+) kB/m);
    return m ? Number(m[1]) * 1024 : null;
  } catch (error) {
    return null;
  }
}

// Polls the resident memory of `pid` every RSS_POLL_MS; the first time it is
// over `limit` bytes, onOver gets the message to report. Returns the stop
// function. No limit, no watch.
function watchRss(pid, limit, label, onOver) {
  if (!limit) return () => {};
  let fired = false;
  const timer = setInterval(() => {
    const rss = readRssBytes(pid);
    if (fired || rss === null || rss <= limit) return;
    fired = true;
    onOver(`${label} used ${Math.round(rss / 2 ** 20)} MB, over the ${Math.round(limit / 2 ** 20)} MB memory limit (E2E_SUITE_RSS_LIMIT_MB); stopped it. ` +
      'One known cause is a failing assert.*equal on a Playwright handle: see scripts/check-assert-playwright-handle.js (#1727).');
  }, RSS_POLL_MS);
  return () => clearInterval(timer);
}

function spawnLogged(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.root, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const write = chunk => {
      fs.appendFileSync(options.log, chunk);
      process.stdout.write(chunk);
    };
    child.stdout.on('data', write);
    child.stderr.on('data', write);
    let memoryError = null;
    const unwatch = watchRss(child.pid, options.rssLimitBytes, options.label || args.join(' '), message => {
      memoryError = message;
      write(`\nE2E memory guard: ${message}\n`);
      child.kill('SIGKILL');
    });
    let interruption = null;
    const forward = signal => {
      interruption = signal;
      child.kill(signal);
    };
    const onInt = () => forward('SIGINT');
    const onTerm = () => forward('SIGTERM');
    process.once('SIGINT', onInt);
    process.once('SIGTERM', onTerm);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      unwatch();
      process.removeListener('SIGINT', onInt);
      process.removeListener('SIGTERM', onTerm);
      // A child may gracefully handle TERM/INT and exit zero. The parent
      // nevertheless was cancelled and must never record successful work.
      resolve({ code: interruption ? 1 : code, signal: interruption || signal, memoryError });
    });
  });
}

function suiteEnv(suite, baseEnv, leafletDir) {
  const env = { ...baseEnv };
  for (const [key, value] of Object.entries(suite.env)) {
    env[key] = value === '$BASE_URL' ? baseEnv.BASE_URL : value === '$LEAFLET_DIR' ? leafletDir : value;
    assert.ok(env[key] !== undefined, `missing environment expansion for ${key}`);
  }
  return env;
}

// #1663: how many parallelSafe suites run at once (E2E_PARALLEL, default 2).
// 1 runs every suite one after another, as before.
const DEFAULT_PARALLEL = 2;
// Each parallel slot gets its own E2E_PORT_BASE, PORT_SLOT_WIDTH apart, so
// suites that pick ports upward from it cannot meet. Suites that run alone
// get no E2E_PORT_BASE, as before.
const PORT_SLOT_BASE = 15000;
const PORT_SLOT_WIDTH = 1000;
// A stopped suite gets SIGTERM, and SIGKILL if it is still there after this.
const STOP_GRACE_MS = 5000;

function parallelSetting(env) {
  const raw = env.E2E_PARALLEL;
  if (raw === undefined || raw === '') return DEFAULT_PARALLEL;
  assert.ok(/^[1-8]$/.test(raw), `E2E_PARALLEL must be a whole number from 1 to 8, got '${raw}'`);
  return Number(raw);
}

// Runs one suite in its own process group beside others. Its output is kept
// until it ends, so its log stays in one piece. stop(signal) signals the
// whole group (the suite's browsers and servers too) and kills what is left
// after STOP_GRACE_MS. When the suite ends, anything it left behind in its
// group is killed, so it cannot hold the output open or disturb the next suite.
// Over the #1727 memory limit (options.rssLimitBytes) the suite is killed and
// memoryError says why, as in spawnLogged.
function spawnGrouped(command, args, options) {
  const child = spawn(command, args, { cwd: options.root, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stderr.on('data', chunk => chunks.push(chunk));
  const killGroup = signal => { try { process.kill(-child.pid, signal); } catch {} };
  let stopped = null;
  let escalation = null;
  let memoryError = null;
  const unwatch = watchRss(child.pid, options.rssLimitBytes, options.label || args.join(' '), message => {
    memoryError = message;
    chunks.push(Buffer.from(`\nE2E memory guard: ${message}\n`));
    child.kill('SIGKILL');
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => killGroup('SIGKILL'));
    child.once('close', (code, signal) => {
      clearTimeout(escalation);
      unwatch();
      // As in spawnLogged: a stopped suite never counts as a success, even
      // when it handles the signal and exits zero.
      resolve({ code: stopped ? 1 : code, signal: signal || stopped, stopped: stopped !== null, output: Buffer.concat(chunks), memoryError });
    });
  });
  function stop(signal) {
    if (stopped) return;
    stopped = signal;
    killGroup(signal);
    escalation = setTimeout(() => killGroup('SIGKILL'), STOP_GRACE_MS);
  }
  return { done, stop };
}

async function runShard(options) {
  const { root, manifestFile, part } = options;
  assert.ok(PARTS.includes(part), `invalid part: ${part}`);
  const { manifest, manifestSha256 } = readManifest(manifestFile, root);
  const baseEnv = { ...process.env, ...options.env };
  const rssLimit = rssLimitBytes(baseEnv);
  const expectedPort = String(partPort(part));
  assert.equal(baseEnv.E2E_PORT, expectedPort, 'part server port must be distinct and pinned');
  assert.equal(baseEnv.BASE_URL, `http://localhost:${expectedPort}`, 'part BASE_URL must match its server');
  const parallel = parallelSetting(baseEnv);
  const outputDir = options.outputDir || path.join(root, '.ci-e2e', `shard-${part}`);
  fs.mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, 'e2e-output.txt');
  const liveness = path.join(outputDir, 'node-liveness-e2e-output.txt');
  const repeat = path.join(outputDir, 'slideover-repeat-output.txt');
  for (const log of [output, liveness, repeat]) fs.writeFileSync(log, '');
  const receipt = {
    version: 2, part, manifestSha256, status: 'failure', parallel,
    runContext: runContext(baseEnv),
    startedAt: new Date().toISOString(), completedAt: null, runs: [],
  };
  const runProcess = options.runProcess || spawnLogged;
  const suites = partSuites(manifest, part);
  const byFile = new Map(suites.map(suite => [suite.file, suite]));
  const runs = expectedRuns(manifest, part);
  const logOf = (expected, suite) => expected.kind === 'repeat-gate' ? repeat : suite.output === 'node-liveness' ? liveness : output;
  const labelOf = (expected, suite) => expected.kind === 'repeat-gate' ? `${suite.file} (repeat-gate)` : suite.file;
  const record = (expected, result, begin) => {
    receipt.runs.push({ ...expected, code: result.code, signal: result.signal, durationMs: Math.round((performance.now() - begin) * 1000) / 1000 });
  };

  // One suite with nothing else running, its output streamed as before.
  async function runAlone(expected) {
    const suite = byFile.get(expected.file);
    const label = labelOf(expected, suite);
    const firstRepeat = expected.kind === 'repeat-gate' && expected.iteration === 1;
    if (expected.kind !== 'repeat-gate' || firstRepeat) console.log(`=== E2E SUITE: ${label} ===`);
    if (expected.kind === 'repeat-gate') console.log(`--- slide-over E2E run ${expected.iteration}/3 ---`);
    const log = logOf(expected, suite);
    const begin = performance.now();
    let leafletDir;
    if (suite.setup && expected.kind === 'suite') {
      assert.ok(baseEnv.RUNNER_TEMP, 'RUNNER_TEMP is required for #315 assets');
      leafletDir = path.join(baseEnv.RUNNER_TEMP, 'corescope-315-leaflet');
      const setup = await runProcess('bash', ['scripts/ci/prepare-e2e-leaflet.sh'], { root, env: baseEnv, log });
      assert.equal(setup.signal, null, '#315 setup terminated by a signal');
      assert.equal(setup.code, 0, '#315 asset preparation failed');
    }
    const result = await runProcess(process.execPath, [suite.file], { root, env: suiteEnv(suite, baseEnv, leafletDir), log, label, rssLimitBytes: rssLimit });
    record(expected, result, begin);
    if (result.memoryError) throw new Error(result.memoryError);
    assert.equal(result.signal, null, `${suite.file} terminated by ${result.signal}`);
    assert.equal(result.code, 0, `${suite.file} failed with exit ${result.code}`);
    if (expected.kind !== 'repeat-gate' || expected.iteration === suite.repeatGate) console.log(`=== E2E SUITE END: ${label} ===`);
  }

  // parallelSafe suites, `parallel` at a time, each in its own port slot,
  // longest first by listed seconds (ties in manifest order), so a long suite
  // does not start last and run on alone. The first failure starts no new
  // suite and stops the running ones.
  function runPool(jobs) {
    return new Promise((resolve, reject) => {
      const seconds = job => byFile.get(job.file).meanSeconds || 0;
      const queue = jobs.map((job, index) => ({ job, index }))
        .sort((a, b) => seconds(b.job) - seconds(a.job) || a.index - b.index).map(item => item.job);
      const free = Array.from({ length: parallel }, (_, slot) => slot);
      const active = new Set();
      let failure = null;
      const portBase = Number(baseEnv.E2E_PORT_BASE || PORT_SLOT_BASE);
      const fail = (error, signal) => {
        if (failure) return;
        failure = error;
        for (const handle of active) handle.stop(signal);
      };
      const interrupt = signal => fail(new Error(`interrupted by ${signal}`), signal);
      const onInt = () => interrupt('SIGINT');
      const onTerm = () => interrupt('SIGTERM');
      process.on('SIGINT', onInt);
      process.on('SIGTERM', onTerm);
      const settle = () => {
        process.removeListener('SIGINT', onInt);
        process.removeListener('SIGTERM', onTerm);
        if (failure) reject(failure); else resolve();
      };
      const launch = () => {
        while (!failure && free.length && queue.length) start(queue.shift(), free.shift());
        if (!active.size) settle();
      };
      const start = (expected, slot) => {
        const suite = byFile.get(expected.file);
        const env = { ...suiteEnv(suite, baseEnv), E2E_PORT_BASE: String(portBase + slot * PORT_SLOT_WIDTH) };
        const begin = performance.now();
        const handle = spawnGrouped(process.execPath, [suite.file], { root, env, label: suite.file, rssLimitBytes: rssLimit });
        active.add(handle);
        handle.done.then(result => {
          active.delete(handle);
          free.push(slot);
          record(expected, result, begin);
          fs.appendFileSync(logOf(expected, suite), result.output);
          // END only for a pass: a suite the runner stopped says STOPPED, one
          // that failed by itself says FAILED.
          const marker = result.stopped ? 'STOPPED' : result.code !== 0 || result.signal !== null ? 'FAILED' : 'END';
          const end = `=== E2E SUITE ${marker}: ${suite.file} ===`;
          process.stdout.write(Buffer.concat([Buffer.from(`=== E2E SUITE: ${suite.file} ===\n`), result.output, Buffer.from(`${end}\n`)]));
          if (result.memoryError) fail(new Error(result.memoryError), 'SIGTERM');
          else if (result.signal !== null) fail(new Error(`${suite.file} terminated by ${result.signal}`), 'SIGTERM');
          else if (result.code !== 0) fail(new Error(`${suite.file} failed with exit ${result.code}`), 'SIGTERM');
          launch();
        }, error => {
          active.delete(handle);
          fail(error, 'SIGTERM');
          launch();
        });
      };
      launch();
    });
  }

  try {
    if (parallel === 1) {
      for (const expected of runs) await runAlone(expected);
    } else {
      // Alone suites first, then the parallelSafe ones, then the repeat gate,
      // which always runs one at a time.
      const safe = new Set(manifest.parallelSafe || []);
      const ordinary = runs.filter(expected => expected.kind === 'suite');
      for (const expected of ordinary.filter(e => !safe.has(e.file))) await runAlone(expected);
      await runPool(ordinary.filter(e => safe.has(e.file)));
      for (const expected of runs.filter(e => e.kind === 'repeat-gate')) await runAlone(expected);
    }
    receipt.status = 'success';
    return receipt;
  } catch (error) {
    receipt.error = error.message;
    throw error;
  } finally {
    // Receipts list the executions in manifest order, however they finished.
    const order = new Map(runs.map((run, index) => [`${run.file}\0${run.kind}\0${run.iteration}`, index]));
    receipt.runs.sort((a, b) => order.get(`${a.file}\0${a.kind}\0${a.iteration}`) - order.get(`${b.file}\0${b.kind}\0${b.iteration}`));
    receipt.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(outputDir, 'result.json'), JSON.stringify(receipt, null, 2) + '\n');
  }
}

async function main() {
  const root = process.cwd();
  const manifestFile = process.env.E2E_MANIFEST || path.join(root, 'scripts/e2e-shards.json');
  if (process.argv[2] === '--validate') {
    const { manifest } = readManifest(manifestFile, root);
    console.log(`E2E assignments: ${manifest.suites.length} suites across three shards, each in exactly one of the six non-empty parts ${PARTS.join(' ')}`);
    return;
  }
  if (process.argv[2] === '--core-part') {
    const { manifest } = readManifest(manifestFile, root);
    console.log(PARTS.find(part => partSuites(manifest, part).some(suite => suite.file === CORE_SUITE)));
    return;
  }
  assert.equal(process.argv.length, 2, 'unexpected arguments');
  await runShard({ root, manifestFile, part: process.env.E2E_PART });
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { spawnLogged, spawnGrouped, parallelSetting, suiteEnv, runShard, rssLimitBytes };
