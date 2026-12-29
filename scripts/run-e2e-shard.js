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
    const limit = options.rssLimitBytes;
    const watch = limit ? setInterval(() => {
      const rss = readRssBytes(child.pid);
      if (rss === null || rss <= limit || memoryError) return;
      memoryError = `${options.label || args.join(' ')} used ${Math.round(rss / 2 ** 20)} MB, over the ${Math.round(limit / 2 ** 20)} MB memory limit (E2E_SUITE_RSS_LIMIT_MB); stopped it. ` +
        'One known cause is a failing assert.*equal on a Playwright handle: see scripts/check-assert-playwright-handle.js (#1727).';
      write(`\nE2E memory guard: ${memoryError}\n`);
      child.kill('SIGKILL');
    }, RSS_POLL_MS) : null;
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
      if (watch) clearInterval(watch);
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

async function runShard(options) {
  const { root, manifestFile, part } = options;
  assert.ok(PARTS.includes(part), `invalid part: ${part}`);
  const { manifest, manifestSha256 } = readManifest(manifestFile, root);
  const baseEnv = { ...process.env, ...options.env };
  const rssLimit = rssLimitBytes(baseEnv);
  const expectedPort = String(partPort(part));
  assert.equal(baseEnv.E2E_PORT, expectedPort, 'part server port must be distinct and pinned');
  assert.equal(baseEnv.BASE_URL, `http://localhost:${expectedPort}`, 'part BASE_URL must match its server');
  const outputDir = options.outputDir || path.join(root, '.ci-e2e', `shard-${part}`);
  fs.mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, 'e2e-output.txt');
  const liveness = path.join(outputDir, 'node-liveness-e2e-output.txt');
  const repeat = path.join(outputDir, 'slideover-repeat-output.txt');
  for (const log of [output, liveness, repeat]) fs.writeFileSync(log, '');
  const receipt = {
    version: 2, part, manifestSha256, status: 'failure',
    runContext: runContext(baseEnv),
    startedAt: new Date().toISOString(), completedAt: null, runs: [],
  };
  const runProcess = options.runProcess || spawnLogged;
  const suites = partSuites(manifest, part);
  const byFile = new Map(suites.map(suite => [suite.file, suite]));
  try {
    for (const expected of expectedRuns(manifest, part)) {
      const suite = byFile.get(expected.file);
      const label = expected.kind === 'repeat-gate' ? `${suite.file} (repeat-gate)` : suite.file;
      const firstRepeat = expected.kind === 'repeat-gate' && expected.iteration === 1;
      if (expected.kind !== 'repeat-gate' || firstRepeat) console.log(`=== E2E SUITE: ${label} ===`);
      if (expected.kind === 'repeat-gate') console.log(`--- slide-over E2E run ${expected.iteration}/3 ---`);
      const log = expected.kind === 'repeat-gate' ? repeat : suite.output === 'node-liveness' ? liveness : output;
      const begin = performance.now();
      let leafletDir;
      if (suite.setup && expected.kind === 'suite') {
        assert.ok(baseEnv.RUNNER_TEMP, 'RUNNER_TEMP is required for #315 assets');
        leafletDir = path.join(baseEnv.RUNNER_TEMP, 'corescope-315-leaflet');
        const setup = await runProcess('bash', ['scripts/ci/prepare-e2e-leaflet.sh'], { root, env: baseEnv, log });
        assert.equal(setup.signal, null, '#315 setup terminated by a signal');
        assert.equal(setup.code, 0, '#315 asset preparation failed');
      }
      const covDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'e2e-cov-'));
      const result = await runProcess(process.execPath, [suite.file], { root, env: { ...suiteEnv(suite, baseEnv, leafletDir), NODE_V8_COVERAGE: covDir }, log, label, rssLimitBytes: rssLimit });
      collectUnrun(covDir, root, suite.file, path.join(outputDir, 'unrun.jsonl'));
      const measured = { ...expected, code: result.code, signal: result.signal, durationMs: Math.round((performance.now() - begin) * 1000) / 1000 };
      receipt.runs.push(measured);
      if (result.memoryError) throw new Error(result.memoryError);
      assert.equal(result.signal, null, `${suite.file} terminated by ${result.signal}`);
      assert.equal(result.code, 0, `${suite.file} failed with exit ${result.code}`);
      if (expected.kind !== 'repeat-gate' || expected.iteration === suite.repeatGate) console.log(`=== E2E SUITE END: ${label} ===`);
    }
    receipt.status = 'success';
    return receipt;
  } catch (error) {
    receipt.error = error.message;
    throw error;
  } finally {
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
// Diagnostic only: the parts of a suite's own file that never ran (V8 block coverage).
function collectUnrun(dir, root, file, out) {
  try {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    const lineOf = (o) => src.slice(0, o).split('\n').length;
    let best = null;
    for (const f of fs.readdirSync(dir)) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      for (const r of j.result) if (r.url.endsWith('/' + file) && (!best || r.functions.length > best.functions.length)) best = r;
    }
    const unrun = [];
    if (best) for (const fn of best.functions) for (const g of fn.ranges) {
      if (g.count === 0) unrun.push([lineOf(g.startOffset), lineOf(g.endOffset), src.slice(g.startOffset, g.endOffset).slice(0, 1500)]);
    }
    fs.appendFileSync(out, JSON.stringify({ file, found: !!best, unrun }) + '\n');
  } catch (e) { fs.appendFileSync(out, JSON.stringify({ file, error: String(e) }) + '\n'); }
  fs.rmSync(dir, { recursive: true, force: true });
}

module.exports = { spawnLogged, suiteEnv, runShard, rssLimitBytes };
