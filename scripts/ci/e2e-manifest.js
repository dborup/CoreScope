'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const SHARDS = [1, 2, 3];
// #1694: every shard runs as two CI jobs ("parts"), 1a, 1b, 2a … 3b.
const PARTS = SHARDS.flatMap(shard => [`${shard}a`, `${shard}b`]);
const CORE_SUITE = 'test-e2e-playwright.js';
const REPEAT_SUITE = 'test-slideover-1056-e2e.js';
const NODE_LIVENESS = 'test-node-liveness-e2e.js';
const LEGACY_EXCLUSIONS = new Set([
  'test-rx-coverage-mobile-nav-e2e.js',
]);
const ENV_KEYS = new Set([
  'BASE_URL', 'CHROMIUM_REQUIRE', 'AXE_SCREENSHOT_DIR',
  'CORESCOPE_SERVER_BIN', 'CORESCOPE_INGESTOR_BIN', 'FIXTURE_DB',
  'CORESCOPE_MIGRATE_BIN', 'CORESCOPE_LEAFLET_DIR',
]);

function suiteFile(file) {
  return typeof file === 'string' && /^test-[A-Za-z0-9_-]+\.js$/.test(file);
}

function discoverSuites(root) {
  const units = new Set([...fs.readFileSync(path.join(root, 'test-all.sh'), 'utf8')
    .matchAll(/^run (test-[A-Za-z0-9_-]+\.js)\s*$/gm)].map(match => match[1]));
  return fs.readdirSync(root).filter(file => /^test-.*\.js$/.test(file)).filter(file => {
    const full = path.join(root, file);
    assert.ok(fs.lstatSync(full).isFile(), `suite must be a regular file: ${file}`);
    // #1697 has an E2E filename but is a VM unit test in the unit registry.
    if (file === 'test-issue-1697-mqtt-mobile-e2e.js' && units.has(file)) return false;
    if (/e2e|playwright/.test(file)) return true;
    return /(?:\b(?:require|import)\s*\(\s*|\bfrom\s*)['"](?:playwright(?:\/[^'"]+)?|@playwright\/test(?:\/[^'"]+)?)['"]/.test(fs.readFileSync(full, 'utf8'));
  }).sort();
}

function validateManifest(manifest, root) {
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest must be an object');
  assert.equal(manifest.version, 1, 'unsupported manifest version');
  assert.ok(Array.isArray(manifest.suites), 'manifest suites must be an array');
  assert.ok(Array.isArray(manifest.exclusions), 'manifest exclusions must be an array');
  const assigned = new Map();
  for (const suite of manifest.suites) {
    assert.ok(suite && typeof suite === 'object', 'invalid suite entry');
    assert.ok(suiteFile(suite.file), `invalid suite filename: ${suite.file}`);
    assert.notEqual(suite.file, 'test-issue-1697-mqtt-mobile-e2e.js', '#1697 must remain in the unit registry');
    assert.ok(SHARDS.includes(suite.shard), `invalid shard for ${suite.file}`);
    assert.ok(!assigned.has(suite.file), `duplicate suite assignment: ${suite.file}`);
    assert.ok(fs.lstatSync(path.join(root, suite.file)).isFile(), `missing suite file: ${suite.file}`);
    assert.ok(suite.env && typeof suite.env === 'object' && !Array.isArray(suite.env), `env must be an object: ${suite.file}`);
    for (const [key, value] of Object.entries(suite.env)) {
      assert.ok(ENV_KEYS.has(key), `unsupported environment key: ${key}`);
      assert.equal(typeof value, 'string', `non-string environment value: ${key}`);
      assert.ok(!/[\x00\r\n]/.test(value), `invalid environment value: ${key}`);
      assert.ok(!value.includes('$') || value === '$BASE_URL' || value === '$LEAFLET_DIR', `unsupported environment expansion: ${key}`);
      if (key === 'BASE_URL') assert.equal(value, '$BASE_URL', 'BASE_URL must use the pinned local shard target');
    }
    assert.ok(['e2e', 'node-liveness'].includes(suite.output), `invalid output for ${suite.file}`);
    assert.equal(suite.output === 'node-liveness', suite.file === NODE_LIVENESS, 'only node liveness uses its separate output');
    if (suite.setup !== undefined) {
      assert.equal(suite.file, 'test-issue-315-estimated-positions-e2e.js', 'setup is only allowed for #315');
      assert.equal(suite.setup, 'leaflet-315', 'unknown suite setup');
    }
    if (suite.repeatGate !== undefined) {
      assert.equal(suite.file, REPEAT_SUITE, 'only slide-over has the repeat gate');
      assert.equal(suite.repeatGate, 3, 'the permanent slide-over gate must run three times');
    }
    assigned.set(suite.file, suite);
  }
  for (const shard of SHARDS) {
    assert.ok(manifest.suites.some(suite => suite.shard === shard), `empty shard ${shard}`);
  }
  for (const suite of manifest.suites) {
    assert.ok(suite.meanSeconds === undefined || (Number.isFinite(suite.meanSeconds) && suite.meanSeconds >= 0), `invalid meanSeconds: ${suite.file}`);
    assert.ok(suite.repeatSeconds === undefined || (Number.isFinite(suite.repeatSeconds) && suite.repeatSeconds >= 0), `invalid repeatSeconds: ${suite.file}`);
  }
  const seen = new Set();
  for (const part of PARTS) {
    const files = partSuites(manifest, part).map(suite => suite.file);
    assert.ok(files.length > 0, `empty part ${part}`);
    for (const file of files) {
      assert.ok(!seen.has(file), `suite in two parts: ${file}`);
      seen.add(file);
    }
  }
  assert.equal(seen.size, manifest.suites.length, 'every suite must be in exactly one part');
  assert.ok(assigned.has(CORE_SUITE), 'missing core Playwright suite');
  assert.ok(assigned.has(NODE_LIVENESS), 'missing node-liveness suite');
  assert.equal(assigned.get(REPEAT_SUITE)?.repeatGate, 3, 'missing permanent slide-over repeat gate');
  // #1663: suites that may run beside another suite (E2E_PARALLEL). Every
  // suite left out runs alone, so a new suite is safe by default.
  if (manifest.parallelSafe !== undefined) {
    assert.ok(Array.isArray(manifest.parallelSafe), 'parallelSafe must be an array');
    const safe = new Set();
    for (const file of manifest.parallelSafe) {
      assert.ok(assigned.has(file), `parallelSafe entry is not an assigned suite: ${file}`);
      assert.ok(!safe.has(file), `duplicate parallelSafe entry: ${file}`);
      assert.equal(assigned.get(file).setup, undefined, `a suite with a setup step runs alone: ${file}`);
      safe.add(file);
    }
  }
  const excluded = new Set();
  for (const entry of manifest.exclusions) {
    assert.ok(entry && LEGACY_EXCLUSIONS.has(entry.file), `unapproved suite exclusion: ${entry?.file}`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 20, `missing exclusion rationale: ${entry.file}`);
    assert.ok(!excluded.has(entry.file), `duplicate exclusion: ${entry.file}`);
    assert.ok(!assigned.has(entry.file), `assigned suite also excluded: ${entry.file}`);
    assert.ok(fs.lstatSync(path.join(root, entry.file)).isFile(), `missing excluded suite: ${entry.file}`);
    excluded.add(entry.file);
  }
  for (const file of discoverSuites(root)) {
    assert.ok(assigned.has(file) || excluded.has(file), `unassigned E2E suite: ${file}`);
  }
  return manifest;
}

function readManifest(file, root) {
  const raw = fs.readFileSync(file, 'utf8');
  return {
    manifest: validateManifest(JSON.parse(raw), root),
    manifestSha256: createHash('sha256').update(raw).digest('hex'),
  };
}

// Splits each shard in two contiguous parts (#1694 review N1): walk the
// shard in manifest order and cut where the running sum of the listed times
// is nearest half the shard's total (the earlier cut on a tie). Part a is a
// prefix of the shard, so a new suite only moves the cut: every suite keeps
// its predecessors, and an order dependency between neighbours stays in one
// part unless the cut falls between them. Every job computes the same cut.
function partAssignment(manifest) {
  const weight = suite => (suite.meanSeconds || 0) + (suite.repeatSeconds || 0);
  const partOf = new Map();
  for (const shard of SHARDS) {
    const suites = manifest.suites.filter(suite => suite.shard === shard);
    const half = suites.reduce((total, suite) => total + weight(suite), 0) / 2;
    let cut = 1, nearest = Infinity, running = 0;
    for (let i = 0; i < suites.length - 1; i++) {
      running += weight(suites[i]);
      if (Math.abs(running - half) < nearest) { nearest = Math.abs(running - half); cut = i + 1; }
    }
    suites.forEach((suite, i) => partOf.set(suite.file, `${shard}${i < cut ? 'a' : 'b'}`));
  }
  return partOf;
}

// The suites of one part, in manifest order.
function partSuites(manifest, part) {
  assert.ok(PARTS.includes(part), `invalid part: ${part}`);
  const partOf = partAssignment(manifest);
  return manifest.suites.filter(suite => partOf.get(suite.file) === part);
}

// Each part's server port is pinned and distinct: 1a 13581 … 3b 13586.
function partPort(part) {
  assert.ok(PARTS.includes(part), `invalid part: ${part}`);
  return 13581 + PARTS.indexOf(part);
}

function expectedRuns(manifest, part) {
  const suites = partSuites(manifest, part);
  const ordinary = suites.map(suite => ({ file: suite.file, kind: 'suite', iteration: 1 }));
  const repeated = suites.flatMap(suite => Array.from({ length: suite.repeatGate || 0 }, (_, index) => ({
    file: suite.file, kind: 'repeat-gate', iteration: index + 1,
  })));
  return [...ordinary, ...repeated];
}

function runContext(env) {
  return { runId: env.GITHUB_RUN_ID || null, attempt: env.GITHUB_RUN_ATTEMPT || null, headSha: env.GITHUB_SHA || null };
}

module.exports = { SHARDS, PARTS, CORE_SUITE, REPEAT_SUITE, NODE_LIVENESS, discoverSuites, validateManifest, readManifest, partAssignment, partSuites, partPort, expectedRuns, runContext };
