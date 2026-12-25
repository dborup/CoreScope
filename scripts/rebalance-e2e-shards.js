#!/usr/bin/env node
// Regenerates the shard assignment in scripts/e2e-shards.json from the
// receipts of green CI runs (#869). Rebalance when the Playwright E2E shard
// durations in the CI job summary drift apart (slowest > ~1.25x fastest), or
// after adding several slow suites:
//
//   gh run download <run-id> -R dborup/CoreScope -p 'e2e-shard-*' -D /tmp/e2e-run-<run-id>
//   node scripts/rebalance-e2e-shards.js [--keep-shards] /tmp/e2e-run-<run-id> [/tmp/e2e-run-<other-id> ...]
//
// Each argument is one CI run: a directory holding the receipts of all six
// parts, e2e-shard-{1a,1b,2a,2b,3a,3b}/result.json, or of an older run's three
// jobs, e2e-shard-{1,2,3}/result.json. Several runs are averaged per suite.
// Suites are assigned longest-first to the lightest shard; --keep-shards only
// updates the times and leaves every suite in its shard. A suite that no run
// measured keeps its old meanSeconds. Suite order within a shard follows the
// existing manifest order. Each CI job splits its shard in two parts from
// these times (#1694, scripts/ci/e2e-manifest.js), so they decide the balance
// of the six jobs too.
//
// #1663: receipts of a run with E2E_PARALLEL above 1 are refused: the
// planner weighs every suite as if it ran alone. Rebalance from a CI run on a
// branch that sets E2E_PARALLEL to '1' in deploy.yml.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SHARDS, PARTS, validateManifest, partSuites } = require('./ci/e2e-manifest');

const round3 = value => Math.round(value * 1000) / 1000;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

// Returns Map file -> { suite: [seconds per run], repeat: [seconds per run] }.
function readTimingInputs(inputs) {
  const samples = new Map();
  for (const input of inputs) {
    const run = new Map();
    // Six-part receipts (#1694) or the three-job receipts of an older run.
    const layout = fs.existsSync(path.join(input, `e2e-shard-${PARTS[0]}`)) ? PARTS : SHARDS;
    for (const shard of layout) {
      const file = path.join(input, `e2e-shard-${shard}`, 'result.json');
      assert.ok(fs.existsSync(file), `missing receipt ${file}`);
      const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(receipt.status, 'success', `${file} is not from a green shard`);
      // #1663: side by side, a suite's duration includes waiting on its
      // neighbour and the part ends sooner than its suites add up to. The
      // planner weighs every suite as if it ran alone, so it would cut the
      // parts wrongly. Until it models the overlap, only receipts of runs
      // with one suite at a time are timing input.
      assert.ok(receipt.parallel === undefined || receipt.parallel === 1,
        `${file} ran parallelSafe suites ${receipt.parallel} at a time (E2E_PARALLEL=${receipt.parallel}); rebalance-e2e-shards.js weighs every suite as if it ran alone, so rebalance from the receipts of a CI run with E2E_PARALLEL '1' in deploy.yml`);
      for (const entry of receipt.runs) {
        assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0, `invalid duration for ${entry.file} in ${file}`);
        if (!run.has(entry.file)) run.set(entry.file, { suite: 0, repeat: 0, seenSuite: false, seenRepeat: false });
        const slot = run.get(entry.file);
        if (entry.kind === 'suite') { slot.suite += entry.durationMs / 1000; slot.seenSuite = true; }
        else { slot.repeat += entry.durationMs / 1000; slot.seenRepeat = true; }
      }
    }
    for (const [name, slot] of run) {
      if (!samples.has(name)) samples.set(name, { suite: [], repeat: [] });
      if (slot.seenSuite) samples.get(name).suite.push(round3(slot.suite));
      if (slot.seenRepeat) samples.get(name).repeat.push(round3(slot.repeat));
    }
  }
  return { samples };
}

// weights: [[name, seconds], ...]. Longest first onto the lightest shard.
function planShards({ shards = SHARDS.length, weights }) {
  const sorted = [...weights].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const bins = Array(shards).fill(0);
  const shardOf = new Map();
  for (const [name, seconds] of sorted) {
    const index = bins.indexOf(Math.min(...bins));
    bins[index] += seconds;
    shardOf.set(name, index + 1);
  }
  return { shardOf, projectedSeconds: bins.map(round3) };
}

function rebalanceManifest({ manifest, root, inputs, keepShards = false }) {
  const { samples } = readTimingInputs(inputs);
  const old = manifest.suites;
  const measured = old.map(suite => {
    const sample = samples.get(suite.file);
    const suiteSeconds = sample && sample.suite.length ? sample.suite : null;
    return {
      suite,
      meanSeconds: suiteSeconds ? round3(mean(suiteSeconds)) : suite.meanSeconds || 0,
      secondsByExecution: suiteSeconds || suite.secondsByExecution,
      repeatSeconds: sample && sample.repeat.length ? round3(mean(sample.repeat)) : 0,
    };
  });
  const plan = planShards({ weights: measured.map(m => [m.suite.file, m.meanSeconds + m.repeatSeconds]) });
  const suites = measured.map(m => {
    const shard = keepShards ? m.suite.shard : plan.shardOf.get(m.suite.file);
    const next = { ...m.suite, shard, meanSeconds: m.meanSeconds };
    if (m.secondsByExecution) next.secondsByExecution = m.secondsByExecution;
    else delete next.secondsByExecution;
    if (m.repeatSeconds) next.repeatSeconds = m.repeatSeconds;
    return next;
  });
  // Stable order: shard by shard, original relative order inside a shard.
  // --keep-shards keeps the manifest order as it is, so only times change.
  const ordered = keepShards ? suites : [...suites].map((suite, index) => ({ suite, index }))
    .sort((a, b) => a.suite.shard - b.suite.shard || a.index - b.index).map(item => item.suite);
  const weight = suite => suite.meanSeconds + (suite.repeatSeconds || 0);
  const sum = list => round3(list.reduce((total, suite) => total + weight(suite), 0));
  const projectedSeconds = SHARDS.map(shard => sum(ordered.filter(suite => suite.shard === shard)));
  // shardPredictions of the old baseline would be stale after a rebalance.
  const { shardPredictions, algorithm, ...keptMetadata } = manifest.metadata || {};
  const out = {
    ...manifest,
    metadata: {
      ...keptMetadata,
      generatedBy: 'scripts/rebalance-e2e-shards.js',
      method: keepShards
        ? 'Mean suite seconds (plus repeat-gate seconds) from the e2e-shard-*/result.json receipts of green CI runs; every suite stays in its shard (--keep-shards); unmeasured suites keep their old meanSeconds. Each CI job splits its shard in two contiguous parts from these times.'
        : 'Mean suite seconds (plus repeat-gate seconds) from the e2e-shard-*/result.json receipts of green CI runs; longest first onto the lightest shard; unmeasured suites keep their old meanSeconds. Order inside a shard follows the previous manifest. Each CI job splits its shard in two contiguous parts from these times.',
      projectedSeconds,
      sourceRuns: inputs.map(input => path.basename(path.resolve(input))),
    },
    suites: ordered,
  };
  out.metadata.projectedPartSeconds = PARTS.map(part => sum(partSuites(out, part)));
  return validateManifest(out, root);
}

// One suite per line keeps rebalance diffs reviewable.
function formatManifest(manifest) {
  const { suites, ...head } = manifest;
  const { exclusions, ...rest } = head;
  const top = JSON.stringify({ ...rest, exclusions }, null, 2);
  return `${top.slice(0, -2)},\n  "suites": [\n${suites.map(suite => `    ${JSON.stringify(suite)}`).join(',\n')}\n  ]\n}\n`;
}

function main(argv) {
  const root = process.cwd();
  let output = path.join(root, 'scripts/e2e-shards.json');
  const inputs = [];
  let keepShards = false;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--output') output = path.resolve(argv[++index]);
    else if (argv[index] === '--keep-shards') keepShards = true;
    else inputs.push(argv[index]);
  }
  assert.ok(inputs.length > 0, 'usage: rebalance-e2e-shards.js [--keep-shards] [--output file] <ci-run-dir>...');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts/e2e-shards.json'), 'utf8'));
  const out = rebalanceManifest({ manifest, root, inputs, keepShards });
  fs.writeFileSync(output, formatManifest(out));
  console.log(`Wrote ${path.relative(root, output)}. Projected seconds per shard: ${out.metadata.projectedSeconds.join(' / ')}; per part ${PARTS.join(' ')}: ${out.metadata.projectedPartSeconds.join(' / ')}.`);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { readTimingInputs, planShards, rebalanceManifest, formatManifest };
