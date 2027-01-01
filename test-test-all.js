/* test-test-all.js (#174)
 *
 * Self-test for test-all.sh, the unit suite CI runs.
 *
 * 1. Behaviour: a failing file does not stop the run, the summary lists every
 *    failed file, and the exit code is non-zero. The real test-all.sh is run
 *    under /bin/sh (and dash when present) in a temp dir, with its file list
 *    swapped for small fixture files.
 * 2. File list: every entry exists, appears once and runs without a server
 *    or a browser (E2E files belong in the Playwright step of deploy.yml).
 * 3. Registry: every root test-*.js runs in test-all.sh or deploy.yml, or is
 *    listed in KNOWN_UNREGISTERED with a reason. New files cannot go unrun.
 * 4. A file that hangs on a promise that never settles, and so exits 0 by
 *    itself, is counted as failed (#2001; test-unit-test-guard.js tests the
 *    guard itself).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const SRC = fs.readFileSync(path.join(ROOT, 'test-all.sh'), 'utf8');
const RUN_LINE = /^run (\S+)$/;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function registeredFiles() {
  return SRC.split('\n').map((l) => RUN_LINE.exec(l)).filter(Boolean).map((m) => m[1]);
}

// test-all.sh with its file list replaced by `files`.
function scriptWith(files) {
  const out = [];
  let inserted = false;
  for (const line of SRC.split('\n')) {
    if (!RUN_LINE.test(line)) { out.push(line); continue; }
    if (!inserted) { files.forEach((f) => out.push('run ' + f)); inserted = true; }
  }
  assert(inserted, 'test-all.sh has no `run <file>` lines');
  return out.join('\n');
}

const FIXTURES = {
  'pass-a.js': "console.log('pass-a ran');\n",
  'fail-b.js': "console.log('fail-b ran'); process.exit(3);\n",
  'throw-c.js': "throw new Error('boom');\n",
  'pass-d.js': "console.log('pass-d ran');\n",
  // exits 0 by itself: Node runs out of work while the loop still waits
  'hang-f.js': "(async () => { await new Promise(() => {}); console.log('hang-f done'); })();\n",
};

function runSuite(shell, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-all-'));
  try {
    for (const [name, body] of Object.entries(FIXTURES)) fs.writeFileSync(path.join(dir, name), body);
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'unit-test-guard.js'), path.join(dir, 'scripts', 'unit-test-guard.js'));
    fs.writeFileSync(path.join(dir, 'test-all.sh'), scriptWith(files));
    const r = spawnSync(shell, ['test-all.sh'], { cwd: dir, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The indented lines under "Failed:" in the summary.
function failedList(out) {
  const lines = out.split('\n');
  const i = lines.findIndex((l) => l.trim() === 'Failed:');
  if (i < 0) return [];
  const list = [];
  for (let j = i + 1; j < lines.length && /^ {4}\S/.test(lines[j]); j++) list.push(lines[j].trim());
  return list;
}

const shells = [];
for (const s of ['/bin/sh', '/bin/dash', '/usr/bin/dash']) {
  if (!fs.existsSync(s)) continue;
  const real = fs.realpathSync(s);
  if (!shells.some((x) => x.real === real)) shells.push({ path: s, real });
}

console.log('test-all.sh behaviour');
for (const { path: sh } of shells) {
  test(`${sh}: failures do not stop the run, are listed, and exit non-zero`, () => {
    const r = runSuite(sh, ['pass-a.js', 'fail-b.js', 'throw-c.js', 'missing-e.js', 'pass-d.js']);
    assert.notStrictEqual(r.status, 0, 'exit status must be non-zero, got ' + r.status);
    assert(r.out.includes('pass-d ran'), 'pass-d.js (after the failures) must still run');
    assert(r.out.includes('2 passed, 3 failed (5 files)'), 'summary counts missing:\n' + r.out);
    assert.deepStrictEqual(failedList(r.out), ['fail-b.js', 'throw-c.js', 'missing-e.js']);
    assert(!r.out.includes('All tests passed'), 'must not claim success');
  });

  test(`${sh}: a file that hangs on a promise that never settles fails, though it exits 0 by itself (#2001)`, () => {
    const r = runSuite(sh, ['pass-a.js', 'hang-f.js', 'pass-d.js']);
    assert.notStrictEqual(r.status, 0, 'exit status must be non-zero, got ' + r.status + '\n' + r.out);
    assert(!r.out.includes('hang-f done'), 'the fixture must hang:\n' + r.out);
    assert(r.out.includes('2 passed, 1 failed (3 files)'), 'summary counts missing:\n' + r.out);
    assert.deepStrictEqual(failedList(r.out), ['hang-f.js']);
  });

  test(`${sh}: all green exits 0 with no failure list`, () => {
    const r = runSuite(sh, ['pass-a.js', 'pass-d.js']);
    assert.strictEqual(r.status, 0, 'exit status ' + r.status + '\n' + r.out);
    assert(r.out.includes('2 passed, 0 failed (2 files)'), 'summary counts missing:\n' + r.out);
    assert(r.out.includes('All tests passed'));
    assert.deepStrictEqual(failedList(r.out), []);
  });
}

console.log('test-all.sh file list');
const files = registeredFiles();

test('every registered file exists', () => {
  const missing = files.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  assert.deepStrictEqual(missing, []);
});

test('no file is registered twice', () => {
  const seen = new Set();
  const dup = files.filter((f) => (seen.has(f) ? true : (seen.add(f), false)));
  assert.deepStrictEqual(dup, []);
});

test('no registered file needs a browser or a server (E2E belongs in deploy.yml)', () => {
  const e2e = /require\(['"](@playwright\/test|playwright)['"]\)|chromium\.launch|process\.env\.BASE_URL/;
  const bad = files.filter((f) => e2e.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.deepStrictEqual(bad, []);
});

test('test-all.sh registers itself through this test', () => {
  assert(files.includes('test-test-all.js'));
});

// Root test files that no runner runs yet, with the reason. Fix one, register
// it, and delete its entry here. Do not add a file to this list to get a new
// test past the check below: register it instead.
const KNOWN_UNREGISTERED = {
  'test-rx-coverage-mobile-nav-e2e.js': 'skips while clientRxCoverage is off (the default)',
};

console.log('root test registry');
const deploy = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
const inDeploy = new Set([...deploy.matchAll(/\bnode (test-[\w.-]+\.js)\b/g)].map((m) => m[1]));
const { manifest: e2eManifest } = require('./scripts/ci/e2e-manifest').readManifest(
  path.join(ROOT, 'scripts/e2e-shards.json'), ROOT);
const inE2EManifest = new Set(e2eManifest.suites.map((suite) => suite.file));
const runSomewhere = (f) => files.includes(f) || inDeploy.has(f) || inE2EManifest.has(f);
const rootTests = fs.readdirSync(ROOT).filter((f) => /^test-.*\.js$/.test(f));

test('every root test-*.js runs in test-all.sh or the CI E2E manifest', () => {
  const orphans = rootTests.filter((f) => !runSomewhere(f) && !(f in KNOWN_UNREGISTERED));
  assert.deepStrictEqual(orphans, [], orphans.join(', ') + ' run nowhere: add `run <file>` to ' +
    'test-all.sh (unit) or an assignment in scripts/e2e-shards.json (E2E)');
});

test('KNOWN_UNREGISTERED has no stale entries', () => {
  const stale = Object.keys(KNOWN_UNREGISTERED).filter((f) => !rootTests.includes(f) || runSomewhere(f));
  assert.deepStrictEqual(stale, [], stale.join(', ') + ': deleted or now registered, remove from KNOWN_UNREGISTERED');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
