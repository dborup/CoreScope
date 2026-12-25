#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SHARDS, PARTS, CORE_SUITE, readManifest, partSuites, expectedRuns, runContext } = require('./ci/e2e-manifest');

function requireFile(file) {
  assert.ok(fs.lstatSync(file).isFile(), `missing or non-regular shard artifact: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

function aggregateShards({ root, manifestFile, artifactsDir, outputDir = root, env = process.env }) {
  const { manifest, manifestSha256 } = readManifest(manifestFile, root);
  const current = runContext(env);
  const receipts = [];
  const logs = [];
  // #1694: receipts of the older three-job layout (e2e-shard-1..3, receipt
  // version 1) come from a branch that predates the six parts. Say so
  // instead of reporting a bare missing file.
  for (const shard of SHARDS) {
    assert.ok(!fs.existsSync(path.join(artifactsDir, `e2e-shard-${shard}`)),
      `three-job receipt e2e-shard-${shard} found: this report needs the six part receipts e2e-shard-${PARTS.join(', e2e-shard-')}; merge master into the branch and run the full CI again`);
  }
  for (const part of PARTS) {
    assert.equal(env[`E2E_${part.toUpperCase()}_RESULT`], 'success', `current part ${part} result must be success`);
    const folder = path.join(artifactsDir, `e2e-shard-${part}`);
    assert.ok(fs.existsSync(path.join(folder, 'result.json')), `missing receipt of part ${part}: e2e-shard-${part}/result.json`);
    const receipt = JSON.parse(requireFile(path.join(folder, 'result.json')));
    assert.ok(receipt.version !== 1, `three-job receipt (version 1) in e2e-shard-${part}: merge master into the branch and run the full CI again`);
    assert.equal(receipt.version, 2, `unsupported receipt version: part ${part}`);
    assert.equal(receipt.part, part, 'artifact assigned to wrong part');
    assert.equal(receipt.manifestSha256, manifestSha256, `stale manifest receipt: part ${part}`);
    assert.deepEqual({ runId: receipt.runContext?.runId, headSha: receipt.runContext?.headSha },
      { runId: current.runId, headSha: current.headSha }, `receipt from a different CI run or head: part ${part}`);
    if (current.attempt === null) {
      assert.equal(receipt.runContext.attempt, null, 'local receipt unexpectedly has a CI attempt');
    } else {
      const previous = receipt.runContext.attempt;
      assert.ok(/^[1-9][0-9]*$/.test(current.attempt) && /^[1-9][0-9]*$/.test(previous), 'invalid receipt attempt');
      assert.ok(Number.isSafeInteger(Number(current.attempt)) && Number.isSafeInteger(Number(previous)), 'unsafe receipt attempt');
      // --failed reruns carry over already successful jobs. Their older
      // receipts remain valid for the same run/head/manifest, but never for
      // a newer attempt. The actual current needs.result was checked above.
      assert.ok(Number(previous) <= Number(current.attempt), `receipt from a future attempt: part ${part}`);
    }
    assert.equal(receipt.status, 'success', `part ${part} did not succeed`);
    assert.ok(Number.isFinite(Date.parse(receipt.startedAt)) && Number.isFinite(Date.parse(receipt.completedAt)), 'invalid receipt timestamps');
    assert.ok(Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt), 'receipt end precedes start');
    assert.ok(Array.isArray(receipt.runs), `missing run receipt: part ${part}`);
    const expected = expectedRuns(manifest, part);
    const own = new Set(expected.map(run => run.file));
    const ran = new Set(receipt.runs.filter(run => run.kind === 'suite').map(run => run.file));
    for (const run of receipt.runs) assert.ok(own.has(run.file), `suite ran in the wrong part: ${run.file} in part ${part}`);
    for (const file of own) assert.ok(ran.has(file), `suite did not run: ${file} (part ${part})`);
    assert.equal(receipt.runs.length, expected.length, `missing or extra suite execution: part ${part}`);
    for (const [index, run] of receipt.runs.entries()) {
      assert.deepEqual({ file: run.file, kind: run.kind, iteration: run.iteration }, expected[index], `incorrect suite execution: part ${part}, index ${index}`);
      assert.equal(run.code, 0, `failed child receipt: ${run.file}`);
      assert.equal(run.signal, null, `signalled child receipt: ${run.file}`);
      assert.ok(Number.isFinite(run.durationMs) && run.durationMs >= 0, `invalid duration: ${run.file}`);
    }
    logs.push(requireFile(path.join(folder, 'e2e-output.txt')));
    requireFile(path.join(folder, 'node-liveness-e2e-output.txt'));
    requireFile(path.join(folder, 'slideover-repeat-output.txt'));
    receipts.push(receipt);
  }
  // Each part ran exactly its own suites (above) and the parts split the
  // manifest, so this is the count of suites that ran in the whole run.
  const suitesRun = receipts.reduce((total, receipt) => total + receipt.runs.filter(run => run.kind === 'suite').length, 0);
  assert.equal(suitesRun, manifest.suites.length, 'every suite must run exactly once');
  const corePart = PARTS.find(part => partSuites(manifest, part).some(suite => suite.file === CORE_SUITE));
  const coverageFiles = [];
  const coverageNames = new Set();
  // Coverage is optional, but every verified part can contribute it. Retain
  // the core names used by the badge workflow and namespace other parts so
  // common collector filenames cannot silently overwrite one another.
  for (const part of PARTS) {
    const coverageSource = path.join(artifactsDir, `e2e-shard-${part}`, 'coverage');
    if (!fs.existsSync(coverageSource)) continue;
    for (const file of fs.readdirSync(coverageSource)) {
      assert.ok(/^[a-zA-Z0-9_-]+\.json$/.test(file), `unexpected coverage artifact: ${file}`);
      const raw = requireFile(path.join(coverageSource, file));
      JSON.parse(raw);
      const name = part === corePart ? file : `shard-${part}-${file}`;
      assert.ok(!coverageNames.has(name), `duplicate coverage artifact target: ${name}`);
      coverageNames.add(name);
      coverageFiles.push({ name, raw });
    }
  }
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'e2e-output.txt'), logs.join('\n'));
  if (coverageFiles.length) {
    const coverageTarget = path.join(outputDir, '.nyc_output');
    fs.mkdirSync(coverageTarget, { recursive: true });
    for (const { name, raw } of coverageFiles) fs.writeFileSync(path.join(coverageTarget, name), raw);
  }
  const report = {
    version: 2, manifestSha256, status: 'success', corePart,
    runContext: runContext(env),
    suiteCount: manifest.suites.length,
    suitesRun,
    parts: PARTS,
    // #1663: a part's wall time, from its receipt's start to its end. With
    // suites side by side (E2E_PARALLEL) the sum of its runs is larger.
    partDurationsMs: receipts.map(receipt => Date.parse(receipt.completedAt) - Date.parse(receipt.startedAt)),
    receipts,
  };
  fs.writeFileSync(path.join(outputDir, 'e2e-shards-report.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}

if (require.main === module) {
  try {
    const root = process.cwd();
    const report = aggregateShards({
      root, manifestFile: process.env.E2E_MANIFEST || path.join(root, 'scripts/e2e-shards.json'),
      artifactsDir: process.env.E2E_ARTIFACTS || path.join(root, '.ci-e2e', 'downloaded'),
    });
    console.log(`Verified ${report.suitesRun} of ${report.suiteCount} suites, each run once, and every repeat across the six successful parts ${report.parts.join(' ')}`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { aggregateShards };
