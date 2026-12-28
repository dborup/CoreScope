'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { PARTS, validateManifest, expectedRuns, partAssignment, partSuites, partPort } = require('./scripts/ci/e2e-manifest');
const { aggregateShards } = require('./scripts/report-e2e-shards');

function successfulResults(extra = {}) {
  const results = Object.fromEntries(PARTS.map(part => [`E2E_${part.toUpperCase()}_RESULT`, 'success']));
  return { ...process.env, ...results, ...extra };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci434-shard-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'test-all.sh'), '#!/bin/sh\n');
  const scripts = {
    'test-node-liveness-e2e.js': "console.log('999 passed, 0 failed');\n",
    'test-e2e-playwright.js': "console.log('3 passed, 0 failed');\n",
    'test-slideover-1056-e2e.js': "console.log('2 passed, 0 failed');\n",
    'test-probe-e2e.js': 'console.log(process.env.' + "BASE_URL + '|' + process.env.CHROMIUM_REQUIRE);console.log('1 passed, 0 failed');\n",
    'test-alpha-e2e.js': "console.log('1 passed, 0 failed');\n",
    'test-delta-e2e.js': "console.log('1 passed, 0 failed');\n",
    'test-gamma-e2e.js': "console.log('1 passed, 0 failed');\n",
  };
  for (const [file, source] of Object.entries(scripts)) fs.writeFileSync(path.join(root, file), source);
  const manifest = {
    version: 1, exclusions: [], suites: [
      // Parts (#1694, contiguous cut nearest half of each shard's time):
      // 1a liveness, 1b alpha; 2a delta, 2b core + probe; 3a slide-over,
      // 3b gamma.
      { file: 'test-node-liveness-e2e.js', shard: 1, env: {}, output: 'node-liveness', meanSeconds: 3 },
      { file: 'test-alpha-e2e.js', shard: 1, env: { BASE_URL: '$BASE_URL' }, output: 'e2e', meanSeconds: 1 },
      { file: 'test-delta-e2e.js', shard: 2, env: { BASE_URL: '$BASE_URL' }, output: 'e2e', meanSeconds: 6 },
      { file: 'test-e2e-playwright.js', shard: 2, env: { BASE_URL: '$BASE_URL' }, output: 'e2e', meanSeconds: 5 },
      { file: 'test-probe-e2e.js', shard: 2, env: { BASE_URL: '$BASE_URL', CHROMIUM_REQUIRE: '1' }, output: 'e2e', meanSeconds: 2 },
      { file: 'test-slideover-1056-e2e.js', shard: 3, env: { BASE_URL: '$BASE_URL' }, output: 'e2e', repeatGate: 3, meanSeconds: 1, repeatSeconds: 3 },
      { file: 'test-gamma-e2e.js', shard: 3, env: { BASE_URL: '$BASE_URL' }, output: 'e2e', meanSeconds: 2 },
    ],
  };
  const manifestFile = path.join(root, 'e2e-shards.json');
  function save() { fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n'); }
  save();
  function run(part, args = [], extraEnv = {}) {
    return spawnSync(process.execPath, [path.join(__dirname, 'scripts/run-e2e-shard.js'), ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, E2E_MANIFEST: manifestFile, E2E_PART: part, E2E_PORT: String(partPort(part)), BASE_URL: `http://localhost:${partPort(part)}`, ...extraEnv },
    });
  }
  function receipt(part) { return JSON.parse(fs.readFileSync(path.join(root, '.ci-e2e', `shard-${part}`, 'result.json'), 'utf8')); }
  function artifacts() {
    const folder = path.join(root, 'artifacts');
    fs.mkdirSync(folder, { recursive: true });
    for (const part of PARTS) fs.cpSync(path.join(root, '.ci-e2e', `shard-${part}`), path.join(folder, `e2e-shard-${part}`), { recursive: true });
    return folder;
  }
  return { root, manifest, manifestFile, run, receipt, save, artifacts };
}

test('guard validates current assignments and rejects newly added browser files', t => {
  const f = fixture(t);
  assert.equal(validateManifest(f.manifest, f.root), f.manifest);
  // Mutant: a new conventionally named E2E has no shard assignment.
  fs.writeFileSync(path.join(f.root, 'test-new_unassigned-e2e.js'), 'console.log("not run");\n');
  assert.throws(() => validateManifest(f.manifest, f.root), /unassigned E2E suite: test-new_unassigned-e2e\.js/);
  fs.unlinkSync(path.join(f.root, 'test-new_unassigned-e2e.js'));
  // Non-e2e names which import Playwright must not fall outside discovery.
  fs.writeFileSync(path.join(f.root, 'test-new-browser.js'), 'const { chromium } = requ' + "ire('playwright');\n");
  assert.throws(() => validateManifest(f.manifest, f.root), /unassigned E2E suite: test-new-browser\.js/);
  fs.unlinkSync(path.join(f.root, 'test-new-browser.js'));
  fs.writeFileSync(path.join(f.root, 'test-new-import.js'), 'const browser = await imp' + "ort('playwright');\n");
  assert.throws(() => validateManifest(f.manifest, f.root), /unassigned E2E suite: test-new-import\.js/);
});

test('guard rejects duplicate assignments, missing assignments, invalid shards and traversal', t => {
  const f = fixture(t);
  for (const change of [
    manifest => manifest.suites.push({ ...manifest.suites[4], shard: 1 }),
    manifest => { manifest.suites = manifest.suites.filter(suite => suite.file !== 'test-probe-e2e.js'); },
    manifest => { manifest.suites[4].shard = 4; },
    manifest => { manifest.suites[4].file = '../test-probe-e2e.js'; },
    manifest => { manifest.suites[4].file = '/tmp/test-probe-e2e.js'; },
    manifest => { manifest.suites[5].repeatGate = 2; },
    manifest => { manifest.suites[4].output = 'node-liveness'; },
    manifest => { manifest.suites[4].env.BASE_URL = '$(touch forbidden)'; },
    manifest => manifest.exclusions.push({ file: 'test-probe-e2e.js', reason: 'a new file must not receive an ad-hoc exclusion' }),
  ]) {
    const mutated = structuredClone(f.manifest);
    change(mutated);
    assert.throws(() => validateManifest(mutated, f.root));
  }
});

test('unit registry cannot hide newly added browser imports or E2E filenames', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'test-new-browser.js'), 'const { chromium } = requ' + "ire('playwright');\n");
  fs.writeFileSync(path.join(f.root, 'test-all.sh'), '#!/bin/sh\nrun test-new-browser.js\n');
  assert.throws(() => validateManifest(f.manifest, f.root), /unassigned E2E suite: test-new-browser.js/);
  fs.unlinkSync(path.join(f.root, 'test-new-browser.js'));
  fs.writeFileSync(path.join(f.root, 'test-added-e2e.js'), 'console.log("browser suite");\n');
  fs.appendFileSync(path.join(f.root, 'test-all.sh'), 'run test-added-e2e.js\n');
  assert.throws(() => validateManifest(f.manifest, f.root), /unassigned E2E suite: test-added-e2e.js/);
});

test('manifest cannot override the pinned local BASE_URL', t => {
  const f = fixture(t);
  for (const target of ['https://staging.invalid', 'https://production.invalid', 'http://localhost:13581']) {
    const manifest = structuredClone(f.manifest);
    manifest.suites[4].env.BASE_URL = target;
    assert.throws(() => validateManifest(manifest, f.root), /BASE_URL/);
  }
});

test('parent interruption remains failure when the child handles the signal and exits zero', async t => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, 'test-node-liveness-e2e.js'),
      `process.on('${signal}', () => process.exit(0));console.log('CHILD_READY');setTimeout(() => process.exit(2), 5000);\n`);
    const child = spawn(process.execPath, [path.join(__dirname, 'scripts/run-e2e-shard.js')], {
      cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, E2E_MANIFEST: f.manifestFile, E2E_PART: '1a', E2E_PORT: '13581', BASE_URL: 'http://localhost:13581' },
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('child readiness timed out')), 4000);
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('CHILD_READY')) { clearTimeout(timeout); resolve(); }
      });
      child.once('error', reject);
    });
    assert.ok(child.kill(signal), 'signal only the spawned runner after its child is ready');
    const result = await exit;
    assert.notEqual(result.code, 0, 'cancelled runner must not report success after a graceful child exit');
    const receipt = f.receipt('1a');
    assert.equal(receipt.status, 'failure');
    assert.equal(receipt.runs[0].signal, signal);
  }
});

test('runner executes real child processes, preserves env, repeats only on owning shard, and records every run', t => {
  const f = fixture(t);
  for (const part of PARTS) {
    const result = f.run(part);
    assert.equal(result.status, 0, result.stderr);
    const receipt = f.receipt(part);
    assert.equal(receipt.status, 'success');
    assert.deepEqual(receipt.runs.map(({ file, kind, iteration }) => ({ file, kind, iteration })), expectedRuns(f.manifest, part));
    assert.ok(receipt.runs.every(run => run.code === 0 && run.signal === null && Number.isFinite(run.durationMs)));
  }
  assert.match(fs.readFileSync(path.join(f.root, '.ci-e2e/shard-2b/e2e-output.txt'), 'utf8'), /http:\/\/localhost:13584\|1/);
  assert.equal(f.receipt('3a').runs.length, 4, 'one ordinary and three repeat executions');
  const report = aggregateShards({ root: f.root, manifestFile: f.manifestFile, artifactsDir: f.artifacts(), outputDir: path.join(f.root, 'report'), env: successfulResults() });
  assert.equal(report.status, 'success');
  const combined = fs.readFileSync(path.join(f.root, 'report/e2e-output.txt'), 'utf8');
  assert.doesNotMatch(combined, /999 passed/, 'node-liveness remains excluded from original badge summary');
  assert.equal((combined.match(/2 passed/g) || []).length, 1, 'repeat gate remains excluded from original badge summary');
});

test('real child non-zero exit and signal fail the shard without running later suites', t => {
  for (const source of ['process.exit(23);\n', "process.kill(process.pid, 'SIGTERM');\n"]) {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, 'test-e2e-playwright.js'), source);
    fs.writeFileSync(path.join(f.root, 'test-probe-e2e.js'), "require('node:fs').writeFileSync('incorrectly-ran', 'yes');\n");
    const result = f.run('2b');
    assert.notEqual(result.status, 0);
    assert.ok(!fs.existsSync(path.join(f.root, 'incorrectly-ran')), 'fail-fast must prevent next suite');
    const receipt = f.receipt('2b');
    assert.equal(receipt.status, 'failure');
    assert.equal(receipt.runs.length, 1);
    assert.ok(receipt.runs[0].code !== 0 || receipt.runs[0].signal !== null);
  }
});

// The guard reads /proc, so it is there on Linux (CI) only.
test('#1727 a suite over the memory limit is stopped with a clear message and later suites do not run', { skip: !fs.existsSync('/proc/self/status') && 'no /proc on this system' }, t => {
  const f = fixture(t);
  // Grows ~16 MB every 20 ms, so the guard gets more than one look. It stops
  // on its own at 600 MB and exits 0, so a guard that never fires fails this
  // test instead of taking the machine.
  fs.writeFileSync(path.join(f.root, 'test-e2e-playwright.js'),
    "const b = []; setInterval(() => { b.push(Buffer.alloc(16 * 2 ** 20, 1)); if (b.length * 16 >= 600) { console.log('NOT STOPPED'); process.exit(0); } }, 20);\n");
  fs.writeFileSync(path.join(f.root, 'test-probe-e2e.js'), "require('node:fs').writeFileSync('incorrectly-ran', 'yes');\n");
  const result = f.run('2b', [], { E2E_SUITE_RSS_LIMIT_MB: '200' });
  assert.notEqual(result.status, 0);
  const out = result.stdout + result.stderr;
  assert.doesNotMatch(out, /NOT STOPPED/, 'the guard never stopped the suite');
  assert.match(out, /test-e2e-playwright\.js used \d+ MB, over the 200 MB memory limit/);
  assert.match(out, /check-assert-playwright-handle/, 'the message points at the likely cause');
  assert.ok(!fs.existsSync(path.join(f.root, 'incorrectly-ran')), 'fail-fast must prevent next suite');
  const receipt = f.receipt('2b');
  assert.equal(receipt.status, 'failure');
  assert.equal(receipt.runs.length, 1);
  assert.equal(receipt.runs[0].signal, 'SIGKILL');
  assert.match(receipt.error, /over the 200 MB memory limit/);
  assert.match(fs.readFileSync(path.join(f.root, '.ci-e2e/shard-2b/e2e-output.txt'), 'utf8'), /over the 200 MB memory limit/, 'the message is in the shard log');
});

test('#1727 the memory limit defaults to 4096 MB and refuses a value that is not a positive number', t => {
  const { rssLimitBytes } = require('./scripts/run-e2e-shard');
  assert.equal(rssLimitBytes({}), 4096 * 2 ** 20);
  assert.equal(rssLimitBytes({ E2E_SUITE_RSS_LIMIT_MB: '512' }), 512 * 2 ** 20);
  for (const bad of ['0', '-1', 'abc', ' ']) assert.throws(() => rssLimitBytes({ E2E_SUITE_RSS_LIMIT_MB: bad }), /E2E_SUITE_RSS_LIMIT_MB/);
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'test-alpha-e2e.js'), "require('node:fs').writeFileSync('incorrectly-ran', 'yes');\n");
  const result = f.run('1b', [], { E2E_SUITE_RSS_LIMIT_MB: 'abc' });
  assert.notEqual(result.status, 0, 'a bad limit fails the shard');
  assert.match(result.stderr, /E2E_SUITE_RSS_LIMIT_MB must be a positive number/);
  assert.ok(!fs.existsSync(path.join(f.root, 'incorrectly-ran')), 'no suite runs under a bad limit');
});

test('report imports coverage from every successful shard without overwriting shared filenames', t => {
  const f = fixture(t);
  for (const part of PARTS) assert.equal(f.run(part).status, 0);
  const artifactsDir = f.artifacts();
  for (const shard of ['1a', '2b', '3a']) {
    const coverage = path.join(artifactsDir, `e2e-shard-${shard}`, 'coverage');
    fs.mkdirSync(coverage);
    fs.writeFileSync(path.join(coverage, 'e2e-coverage.json'), JSON.stringify({ shard }));
  }
  // The core suite runs in part 2b, which keeps the badge's file names.
  fs.writeFileSync(path.join(artifactsDir, 'e2e-shard-2b/coverage/frontend-coverage.json'), '{"core":true}');
  fs.mkdirSync(path.join(artifactsDir, 'e2e-shard-3b/coverage'));
  fs.writeFileSync(path.join(artifactsDir, 'e2e-shard-3b/coverage/regions-map-coverage.json'), '{"regions":true}');
  const outputDir = path.join(f.root, 'report');
  const options = { root: f.root, manifestFile: f.manifestFile, artifactsDir, outputDir, env: successfulResults() };
  aggregateShards(options);
  const target = path.join(outputDir, '.nyc_output');
  assert.deepEqual(fs.readdirSync(target).sort(), ['e2e-coverage.json', 'frontend-coverage.json', 'shard-1a-e2e-coverage.json', 'shard-3a-e2e-coverage.json', 'shard-3b-regions-map-coverage.json']);
  for (const [file, shard] of [['e2e-coverage.json', '2b'], ['shard-1a-e2e-coverage.json', '1a'], ['shard-3a-e2e-coverage.json', '3a']]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, file), 'utf8')), { shard });
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, 'shard-3b-regions-map-coverage.json'), 'utf8')), { regions: true });
  // Even an unusual core filename must not overwrite a namespaced part file.
  fs.writeFileSync(path.join(artifactsDir, 'e2e-shard-2b/coverage/shard-1a-e2e-coverage.json'), '{"collision":true}');
  assert.throws(() => aggregateShards(options), /duplicate coverage artifact target/);
});

test('report validates optional non-core coverage filenames, regular files and JSON', t => {
  const f = fixture(t);
  for (const part of PARTS) assert.equal(f.run(part).status, 0);
  const artifactsDir = f.artifacts();
  const folder = path.join(artifactsDir, 'e2e-shard-3b/coverage');
  fs.mkdirSync(folder);
  const options = { root: f.root, manifestFile: f.manifestFile, artifactsDir, outputDir: path.join(f.root, 'report'), env: successfulResults() };
  const unexpected = path.join(folder, 'coverage.txt');
  fs.writeFileSync(unexpected, '{}');
  assert.throws(() => aggregateShards(options), /unexpected coverage artifact/);
  fs.unlinkSync(unexpected);
  const file = path.join(folder, 'regions-coverage.json');
  fs.writeFileSync(file, '{invalid JSON');
  assert.throws(() => aggregateShards(options), SyntaxError);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => aggregateShards(options), /non-regular shard artifact/);
  fs.rmdirSync(file);
  fs.symlinkSync(path.join(artifactsDir, 'e2e-shard-3b/result.json'), file);
  assert.throws(() => aggregateShards(options), /non-regular shard artifact/);
});

test('report is fail-closed for every shard status, missing artifacts, missing execution, stale manifest and forged success', t => {
  const f = fixture(t);
  for (const part of PARTS) assert.equal(f.run(part).status, 0);
  const artifactsDir = f.artifacts();
  const options = { root: f.root, manifestFile: f.manifestFile, artifactsDir, outputDir: path.join(f.root, 'report'), env: successfulResults() };
  assert.equal(aggregateShards(options).status, 'success');
  for (const shard of PARTS) {
    for (const result of ['failure', 'skipped', 'cancelled', '', undefined]) {
      assert.throws(() => aggregateShards({ ...options, env: { ...options.env, [`E2E_${shard.toUpperCase()}_RESULT`]: result } }), /current part.*result must be success/);
    }
    const file = path.join(artifactsDir, `e2e-shard-${shard}`, 'result.json');
    const original = fs.readFileSync(file, 'utf8');
    for (const status of ['failure', 'skipped', 'cancelled', '']) {
      const receipt = JSON.parse(original);
      receipt.status = status;
      fs.writeFileSync(file, JSON.stringify(receipt));
      assert.throws(() => aggregateShards(options), /did not succeed/);
    }
    for (const mutate of [
      receipt => receipt.runs.pop(),
      receipt => { receipt.runs[0].code = 1; },
      receipt => { receipt.runs[0].signal = 'SIGTERM'; },
      receipt => { receipt.manifestSha256 = '0'.repeat(64); },
      receipt => { receipt.runContext.runId = 'another-run'; },
      receipt => { receipt.part = '4a'; },
      receipt => { receipt.version = 3; },
      receipt => { receipt.runs[0].file = 'test-other-e2e.js'; },
      receipt => { receipt.runs[0].durationMs = -1; },
    ]) {
      const receipt = JSON.parse(original);
      mutate(receipt);
      fs.writeFileSync(file, JSON.stringify(receipt));
      assert.throws(() => aggregateShards(options));
    }
    fs.unlinkSync(file);
    assert.throws(() => aggregateShards(options));
    fs.writeFileSync(file, original);
  }
  const missingLog = path.join(artifactsDir, 'e2e-shard-3b/e2e-output.txt');
  fs.unlinkSync(missingLog);
  assert.throws(() => aggregateShards(options));
});

test('valid earlier-attempt successes carry over, but wrong run/head or future attempts cannot', t => {
  const f = fixture(t);
  for (const part of PARTS) assert.equal(f.run(part).status, 0);
  const artifactsDir = f.artifacts();
  const options = { root: f.root, manifestFile: f.manifestFile, artifactsDir, outputDir: path.join(f.root, 'report'), env: successfulResults({ GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'abc' }) };
  for (const shard of PARTS) {
    const file = path.join(artifactsDir, `e2e-shard-${shard}/result.json`);
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    receipt.runContext = { runId: '123', attempt: shard === '2b' ? '2' : '1', headSha: 'abc' };
    fs.writeFileSync(file, JSON.stringify(receipt));
  }
  assert.equal(aggregateShards(options).status, 'success');
  const file = path.join(artifactsDir, 'e2e-shard-1a/result.json');
  const original = fs.readFileSync(file, 'utf8');
  for (const mutation of [
    receipt => { receipt.runContext.attempt = '3'; },
    receipt => { receipt.runContext.attempt = '0'; },
    receipt => { receipt.runContext.attempt = 'not-a-number'; },
    receipt => { receipt.runContext.headSha = 'different'; },
    receipt => { receipt.runContext.runId = 'different'; },
  ]) {
    const receipt = JSON.parse(original);
    mutation(receipt);
    fs.writeFileSync(file, JSON.stringify(receipt));
    assert.throws(() => aggregateShards(options));
  }
});

// ── #1694: six CI jobs, two parts per shard ─────────────────────────────

test('#1694 each shard splits in two contiguous parts, cut nearest half its listed time (review N1)', t => {
  const f = fixture(t);
  const partOf = partAssignment(f.manifest);
  assert.deepEqual(Object.fromEntries(partOf), {
    'test-node-liveness-e2e.js': '1a', 'test-alpha-e2e.js': '1b',
    'test-delta-e2e.js': '2a', 'test-e2e-playwright.js': '2b', 'test-probe-e2e.js': '2b',
    'test-slideover-1056-e2e.js': '3a', 'test-gamma-e2e.js': '3b',
  });
  assert.deepEqual(partSuites(f.manifest, '2b').map(suite => suite.file), ['test-e2e-playwright.js', 'test-probe-e2e.js']);
  // The cut follows manifest order, not weight: with shard 2 listed as
  // core 5, probe 2, delta 6 (half 6.5) the cut after probe (7) is nearest,
  // so part a is the prefix core + probe. Longest-first would put delta
  // alone in 2a.
  const reordered = structuredClone(f.manifest);
  const delta = reordered.suites.splice(reordered.suites.findIndex(suite => suite.file === 'test-delta-e2e.js'), 1)[0];
  reordered.suites.splice(reordered.suites.findIndex(suite => suite.file === 'test-probe-e2e.js') + 1, 0, delta);
  assert.deepEqual(partSuites(reordered, '2a').map(suite => suite.file), ['test-e2e-playwright.js', 'test-probe-e2e.js']);
  assert.deepEqual(partSuites(reordered, '2b').map(suite => suite.file), ['test-delta-e2e.js']);
  // Two cuts equally near half: the earlier one wins. Shard 3 becomes
  // alpha 2, slide-over 1 + 3, gamma 2 (half 4): after alpha 2 and after
  // slide-over 6 are both 2 away.
  const tie = structuredClone(f.manifest);
  Object.assign(tie.suites.find(suite => suite.file === 'test-alpha-e2e.js'), { shard: 3, meanSeconds: 2 });
  assert.deepEqual(partSuites(tie, '3a').map(suite => suite.file), ['test-alpha-e2e.js']);
  assert.deepEqual(partSuites(tie, '3b').map(suite => suite.file), ['test-slideover-1056-e2e.js', 'test-gamma-e2e.js']);
  // Suites without times still fill both parts: the first suite is part a.
  const untimed = structuredClone(f.manifest);
  for (const suite of untimed.suites) { delete suite.meanSeconds; delete suite.repeatSeconds; }
  assert.equal(validateManifest(untimed, f.root), untimed);
  assert.deepEqual(partSuites(untimed, '2a').map(suite => suite.file), ['test-delta-e2e.js']);
  assert.deepEqual(PARTS.map(part => partPort(part)), [13581, 13582, 13583, 13584, 13585, 13586]);
  assert.throws(() => partPort('4a'), /invalid part/);
  assert.throws(() => partSuites(f.manifest, '1'), /invalid part/);
});

test('#1694 review N1: on the repo manifest part a is a prefix of its shard and a new suite only moves the cut', () => {
  const root = __dirname;
  const { manifest } = require('./scripts/ci/e2e-manifest').readManifest(path.join(root, 'scripts/e2e-shards.json'), root);
  const weight = suite => (suite.meanSeconds || 0) + (suite.repeatSeconds || 0);
  for (const shard of [1, 2, 3]) {
    const files = manifest.suites.filter(suite => suite.shard === shard).map(suite => suite.file);
    const a = partSuites(manifest, `${shard}a`).map(suite => suite.file);
    assert.deepEqual(a, files.slice(0, a.length), `part ${shard}a is the first ${a.length} suites of shard ${shard}`);
  }
  // Add one suite of the shard's median weight at the end, in the middle and
  // at the start of each shard. Only suites next to the cut change part: the
  // moved suites weigh at most half the new suite plus the largest suite.
  for (const shard of [1, 2, 3]) {
    const suites = manifest.suites.filter(suite => suite.shard === shard);
    const weights = suites.map(weight).sort((x, y) => x - y);
    const median = weights[Math.floor(weights.length / 2)];
    const largest = weights[weights.length - 1];
    const before = partAssignment(manifest);
    for (const at of [suites.length, Math.floor(suites.length / 2), 0]) {
      const index = manifest.suites.indexOf(suites[Math.min(at, suites.length - 1)]) + (at === suites.length ? 1 : 0);
      const grown = { ...manifest, suites: [...manifest.suites] };
      grown.suites.splice(index, 0, { file: 'test-added-e2e.js', shard, env: {}, output: 'e2e', meanSeconds: median });
      const after = partAssignment(grown);
      const moved = manifest.suites.filter(suite => before.get(suite.file) !== after.get(suite.file));
      const movedSeconds = moved.reduce((total, suite) => total + weight(suite), 0);
      assert.ok(moved.every(suite => suite.shard === shard), 'no suite of another shard moves');
      assert.ok(movedSeconds <= median / 2 + largest, `shard ${shard}, new suite at ${at}: ${moved.length} suites (${movedSeconds.toFixed(1)} s) moved`);
    }
  }
});

test('#1694 validation refuses an empty part and invalid listed times', t => {
  const f = fixture(t);
  const single = structuredClone(f.manifest);
  single.suites.find(suite => suite.file === 'test-alpha-e2e.js').shard = 2;
  assert.throws(() => validateManifest(single, f.root), /empty part 1b/);
  for (const value of [-1, Number.NaN, '3', null]) {
    const bad = structuredClone(f.manifest);
    bad.suites[1].meanSeconds = value;
    assert.throws(() => validateManifest(bad, f.root), /invalid meanSeconds/);
  }
  const bad = structuredClone(f.manifest);
  bad.suites[5].repeatSeconds = -2;
  assert.throws(() => validateManifest(bad, f.root), /invalid repeatSeconds/);
});

test('#1694 the repo manifest: every suite in exactly one of six non-empty parts, halves of a shard balanced', () => {
  const root = __dirname;
  const { manifest } = require('./scripts/ci/e2e-manifest').readManifest(path.join(root, 'scripts/e2e-shards.json'), root);
  const seen = new Map();
  for (const part of PARTS) {
    const suites = partSuites(manifest, part);
    assert.ok(suites.length > 0, `empty part ${part}`);
    for (const suite of suites) {
      assert.ok(!seen.has(suite.file), `${suite.file} in ${seen.get(suite.file)} and ${part}`);
      assert.equal(String(suite.shard), part[0], `${suite.file} left its shard`);
      seen.set(suite.file, part);
    }
  }
  assert.equal(seen.size, manifest.suites.length);
  const weight = suite => (suite.meanSeconds || 0) + (suite.repeatSeconds || 0);
  for (const shard of [1, 2, 3]) {
    const [a, b] = [`${shard}a`, `${shard}b`].map(part => partSuites(manifest, part).reduce((total, suite) => total + weight(suite), 0));
    const largest = Math.max(...manifest.suites.filter(suite => suite.shard === shard).map(weight));
    // The cut nearest half: the two halves differ by at most one suite.
    assert.ok(Math.abs(a - b) <= largest, `shard ${shard}: ${a} vs ${b} (largest suite ${largest})`);
  }
  const validate = spawnSync(process.execPath, ['scripts/run-e2e-shard.js', '--validate'], { cwd: root, encoding: 'utf8' });
  assert.equal(validate.status, 0, validate.stderr);
  assert.match(validate.stdout, new RegExp(`^E2E assignments: ${manifest.suites.length} suites across three shards, each in exactly one of the six non-empty parts 1a 1b 2a 2b 3a 3b$`, 'm'));
});

test('#1694 runner takes its part from E2E_PART, pins its port and prints the core part', t => {
  const f = fixture(t);
  const core = f.run('1a', ['--core-part']);
  assert.equal(core.status, 0, core.stderr);
  assert.equal(core.stdout.trim(), '2b');
  for (const part of ['', '1', '4a', '1c']) {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'scripts/run-e2e-shard.js')], {
      cwd: f.root, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, E2E_MANIFEST: f.manifestFile, E2E_PART: part, E2E_PORT: '13581', BASE_URL: 'http://localhost:13581' },
    });
    assert.notEqual(result.status, 0, `part '${part}' must be refused`);
    assert.match(result.stderr, /invalid part/);
  }
  const wrongPort = spawnSync(process.execPath, [path.join(__dirname, 'scripts/run-e2e-shard.js')], {
    cwd: f.root, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, E2E_MANIFEST: f.manifestFile, E2E_PART: '2a', E2E_PORT: '13582', BASE_URL: 'http://localhost:13582' },
  });
  assert.notEqual(wrongPort.status, 0);
  assert.match(wrongPort.stderr, /part server port/);
  assert.equal(f.run('2a').status, 0);
  const receipt = f.receipt('2a');
  assert.equal(receipt.version, 2);
  assert.equal(receipt.part, '2a');
  assert.equal(receipt.shard, undefined);
  assert.deepEqual(receipt.runs.map(run => run.file), ['test-delta-e2e.js']);
});

test('#1694 report fails when a part receipt is missing, a suite is missing or a suite ran in two parts', t => {
  const f = fixture(t);
  for (const part of PARTS) assert.equal(f.run(part).status, 0);
  const artifactsDir = f.artifacts();
  const options = { root: f.root, manifestFile: f.manifestFile, artifactsDir, outputDir: path.join(f.root, 'report'), env: successfulResults() };
  const report = aggregateShards(options);
  assert.equal(report.suitesRun, f.manifest.suites.length);
  assert.deepEqual(report.parts, PARTS);
  assert.equal(report.partDurationsMs.length, 6);
  assert.equal(report.corePart, '2b');
  // Missing part receipt: every one of the six.
  for (const part of PARTS) {
    const folder = path.join(artifactsDir, `e2e-shard-${part}`);
    const keep = path.join(f.root, `keep-${part}`);
    fs.renameSync(folder, keep);
    assert.throws(() => aggregateShards(options), new RegExp(`missing receipt of part ${part}: e2e-shard-${part}/result\\.json`));
    fs.renameSync(keep, folder);
  }
  const file3a = path.join(artifactsDir, 'e2e-shard-3a/result.json');
  const file3b = path.join(artifactsDir, 'e2e-shard-3b/result.json');
  const original3a = fs.readFileSync(file3a, 'utf8');
  const original3b = fs.readFileSync(file3b, 'utf8');
  // A suite is missing: part 3b did not run gamma.
  const missing = JSON.parse(original3b);
  missing.runs = missing.runs.filter(run => run.file !== 'test-gamma-e2e.js');
  fs.writeFileSync(file3b, JSON.stringify(missing));
  assert.throws(() => aggregateShards(options), /suite did not run: test-gamma-e2e\.js \(part 3b\)/);
  fs.writeFileSync(file3b, original3b);
  // A suite in two parts: gamma also ran in 3a.
  const twice = JSON.parse(original3a);
  twice.runs.splice(1, 0, JSON.parse(original3b).runs[0]);
  fs.writeFileSync(file3a, JSON.stringify(twice));
  assert.throws(() => aggregateShards(options), /suite ran in the wrong part: test-gamma-e2e\.js in part 3a/);
  // Moved instead of copied: 3a ran gamma, 3b ran nothing.
  const empty = JSON.parse(original3b);
  empty.runs = [];
  fs.writeFileSync(file3b, JSON.stringify(empty));
  assert.throws(() => aggregateShards(options), /suite ran in the wrong part: test-gamma-e2e\.js in part 3a/);
  fs.writeFileSync(file3a, original3a);
  fs.writeFileSync(file3b, original3b);
  assert.equal(aggregateShards(options).status, 'success');
});

test('#1694 receipts of the older three-job layout give a clear error, not a pass', t => {
  const f = fixture(t);
  for (const part of PARTS) assert.equal(f.run(part).status, 0);
  const options = { root: f.root, manifestFile: f.manifestFile, outputDir: path.join(f.root, 'report'), env: successfulResults() };
  // An older branch uploads e2e-shard-1..3 with version 1 receipts.
  const old = path.join(f.root, 'old-artifacts');
  for (const shard of [1, 2, 3]) {
    const folder = path.join(old, `e2e-shard-${shard}`);
    fs.mkdirSync(folder, { recursive: true });
    const runs = f.manifest.suites.filter(suite => suite.shard === shard).map(suite => ({ file: suite.file, kind: 'suite', iteration: 1, code: 0, signal: null, durationMs: 1 }));
    fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ version: 1, shard, status: 'success', runs }));
    for (const log of ['e2e-output.txt', 'node-liveness-e2e-output.txt', 'slideover-repeat-output.txt']) fs.writeFileSync(path.join(folder, log), '');
  }
  assert.throws(() => aggregateShards({ ...options, artifactsDir: old }), /three-job receipt e2e-shard-1 found: this report needs the six part receipts e2e-shard-1a, e2e-shard-1b, e2e-shard-2a, e2e-shard-2b, e2e-shard-3a, e2e-shard-3b/);
  // Mixed: six new parts plus one stray three-job artifact still fails.
  const mixed = f.artifacts();
  fs.cpSync(path.join(old, 'e2e-shard-2'), path.join(mixed, 'e2e-shard-2'), { recursive: true });
  assert.throws(() => aggregateShards({ ...options, artifactsDir: mixed }), /three-job receipt e2e-shard-2 found/);
  fs.rmSync(path.join(mixed, 'e2e-shard-2'), { recursive: true });
  // A version 1 receipt under a part name.
  const file = path.join(mixed, 'e2e-shard-1a/result.json');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...receipt, version: 1, shard: 1 }));
  assert.throws(() => aggregateShards({ ...options, artifactsDir: mixed }), /three-job receipt \(version 1\) in e2e-shard-1a/);
});
