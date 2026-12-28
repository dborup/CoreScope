'use strict';
// #1663: scripts/run-e2e-shard.js runs the suites listed in the manifest's
// parallelSafe list E2E_PARALLEL at a time (default 2); every other suite runs
// alone. These tests run the real runner on small real child processes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { PARTS, validateManifest, expectedRuns, partPort, partSuites } = require('./scripts/ci/e2e-manifest');
const { aggregateShards } = require('./scripts/report-e2e-shards');

const RUNNER = path.join(__dirname, 'scripts/run-e2e-shard.js');

// Every fixture suite records start and end in events.jsonl, holds a marker
// in running/ while it runs, and waits up to WAIT_FOR_PEER ms for another
// marker (WAIT_FOR_PEERS of them, default 1). It prints one line when it starts and one when it ends, so output
// that is streamed beside a peer interleaves and output kept whole does not.
const PROBE = `
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(process.cwd(), 'running');
fs.mkdirSync(dir, { recursive: true });
const me = path.basename(__filename);
const log = event => fs.appendFileSync('events.jsonl', JSON.stringify({ me, at: Date.now(), ...event }) + '\\n');
const others = () => fs.readdirSync(dir).filter(file => file !== me);
log({ ev: 'start', others: others(), portBase: process.env.E2E_PORT_BASE || null });
fs.writeFileSync(path.join(dir, me), '');
console.log(me + ' first line');
const wait = Number(process.env.WAIT_FOR_PEER || 0);
const peers = Number(process.env.WAIT_FOR_PEERS || 1);
const begin = Date.now();
(function tick() {
  const seen = others();
  if (seen.length >= peers || Date.now() - begin >= wait) {
    setTimeout(() => {
      log({ ev: 'end', others: seen });
      fs.unlinkSync(path.join(dir, me));
      console.log(me + ' last line');
      console.log('1 passed, 0 failed');
    }, 100);
    return;
  }
  setTimeout(tick, 10);
})();
`;

// #1694: each shard runs as two parts, cut where the listed times reach
// half the shard. Each shard's first suite lists as many seconds as the rest
// together, so it is part a on its own and the rest is part b.
const SUITES = [
  // shard 1: part 1a, then 1b
  { file: 'test-node-liveness-e2e.js', shard: 1, meanSeconds: 5, output: 'node-liveness' },
  { file: 'test-alone-a-e2e.js', shard: 1, meanSeconds: 1 },
  { file: 'test-shared-a-e2e.js', shard: 1, meanSeconds: 1, parallelSafe: true },
  { file: 'test-shared-b-e2e.js', shard: 1, meanSeconds: 1, parallelSafe: true },
  { file: 'test-alone-b-e2e.js', shard: 1, meanSeconds: 1 },
  { file: 'test-shared-c-e2e.js', shard: 1, meanSeconds: 1, parallelSafe: true },
  // shard 2: part 2a, then 2b
  { file: 'test-alone-c-e2e.js', shard: 2, meanSeconds: 2 },
  { file: 'test-e2e-playwright.js', shard: 2, meanSeconds: 1, parallelSafe: true },
  { file: 'test-shared-d-e2e.js', shard: 2, meanSeconds: 1, parallelSafe: true },
  // shard 3: part 3a, then 3b
  { file: 'test-alone-d-e2e.js', shard: 3, meanSeconds: 3 },
  { file: 'test-slideover-1056-e2e.js', shard: 3, meanSeconds: 1, parallelSafe: true, repeatGate: 3 },
  { file: 'test-shared-e-e2e.js', shard: 3, meanSeconds: 1, parallelSafe: true },
  { file: 'test-shared-f-e2e.js', shard: 3, meanSeconds: 1, parallelSafe: true },
];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci1663-parallel-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'test-all.sh'), '#!/bin/sh\n');
  for (const suite of SUITES) fs.writeFileSync(path.join(root, suite.file), PROBE);
  const manifest = {
    version: 1,
    parallelSafe: SUITES.filter(suite => suite.parallelSafe).map(suite => suite.file),
    exclusions: [],
    suites: SUITES.map(suite => {
      const entry = { file: suite.file, shard: suite.shard, meanSeconds: suite.meanSeconds, env: suite.output ? {} : { BASE_URL: '$BASE_URL' }, output: suite.output || 'e2e' };
      if (suite.repeatGate) entry.repeatGate = suite.repeatGate;
      return entry;
    }),
  };
  const manifestFile = path.join(root, 'e2e-shards.json');
  const save = () => fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  save();
  function env(part, extra) {
    const port = partPort(part);
    const out = { ...process.env, E2E_MANIFEST: manifestFile, E2E_PART: part, E2E_PORT: String(port), BASE_URL: `http://localhost:${port}`, WAIT_FOR_PEER: '1500', ...extra };
    for (const [key, value] of Object.entries(out)) if (value === undefined) delete out[key];
    return out;
  }
  // The runner handles SIGTERM itself (it stops its suites first), so a
  // runner that hangs is ended with SIGKILL at the deadline.
  function run(part, extra = {}, { timeout = 30000 } = {}) {
    fs.rmSync(path.join(root, 'events.jsonl'), { force: true });
    return spawnSync(process.execPath, [RUNNER], { cwd: root, encoding: 'utf8', timeout, killSignal: 'SIGKILL', env: env(part, extra) });
  }
  function events() {
    const file = path.join(root, 'events.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }
  const receipt = part => JSON.parse(fs.readFileSync(path.join(root, '.ci-e2e', `shard-${part}`, 'result.json'), 'utf8'));
  const log = part => fs.readFileSync(path.join(root, '.ci-e2e', `shard-${part}`, 'e2e-output.txt'), 'utf8');
  return { root, manifest, manifestFile, save, env, run, events, receipt, log };
}

const starts = events => events.filter(event => event.ev === 'start');
const ends = events => events.filter(event => event.ev === 'end');
const isShared = file => SUITES.find(suite => suite.file === file).parallelSafe === true;

test('manifest: parallelSafe lists assigned suites only, once each, and may be left out', t => {
  const f = fixture(t);
  assert.equal(validateManifest(f.manifest, f.root), f.manifest);
  const without = structuredClone(f.manifest);
  delete without.parallelSafe;
  assert.equal(validateManifest(without, f.root), without, 'no list means every suite runs alone');
  for (const [change, message] of [
    [m => { m.parallelSafe = 'test-shared-a-e2e.js'; }, /parallelSafe must be an array/],
    [m => m.parallelSafe.push('test-shared-a-e2e.js'), /duplicate parallelSafe entry: test-shared-a-e2e\.js/],
    [m => m.parallelSafe.push('test-typo-e2e.js'), /parallelSafe entry is not an assigned suite: test-typo-e2e\.js/],
    [m => m.parallelSafe.push(42), /parallelSafe entry is not an assigned suite: 42/],
  ]) {
    const mutated = structuredClone(f.manifest);
    change(mutated);
    assert.throws(() => validateManifest(mutated, f.root), message);
  }
});

test('manifest: a suite with a setup step cannot be parallelSafe', t => {
  const f = fixture(t);
  const file = 'test-issue-315-estimated-positions-e2e.js';
  fs.writeFileSync(path.join(f.root, file), PROBE);
  const mutated = structuredClone(f.manifest);
  mutated.suites.push({ file, shard: 1, env: {}, output: 'e2e', setup: 'leaflet-315' });
  assert.equal(validateManifest(structuredClone(mutated), f.root).suites.length, SUITES.length + 1);
  mutated.parallelSafe.push(file);
  assert.throws(() => validateManifest(mutated, f.root), /suite with a setup step runs alone: test-issue-315/);
});

test('the workflow sets E2E_PARALLEL once, for every E2E part, so one edit switches it off', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '.github/workflows/deploy.yml'), 'utf8');
  assert.equal((workflow.match(/E2E_PARALLEL:/g) || []).length, 1, 'one setting');
  const topEnv = workflow.split(/\n(?=\S)/).find(block => block.startsWith('env:'));
  assert.match(topEnv, /\n  E2E_PARALLEL: '[1-8]'\n/, 'in the workflow-wide env, which every part job inherits');
  assert.match(workflow, /run: node scripts\/run-e2e-shard\.js\n/, 'the runner reads it from the environment');
});

test('E2E_PARALLEL must be a whole number from 1 to 8, and a bad value runs nothing', t => {
  const f = fixture(t);
  for (const value of ['0', '9', 'two', '1.5', '-1', ' 2']) {
    const result = f.run('1b', { E2E_PARALLEL: value });
    assert.notEqual(result.status, 0, `E2E_PARALLEL=${JSON.stringify(value)} must be refused`);
    assert.match(result.stderr, /E2E_PARALLEL must be a whole number from 1 to 8/);
    assert.deepEqual(f.events(), [], 'no suite may start');
  }
});

test('default runs two parallelSafe suites at once, each with its own port range', t => {
  const f = fixture(t);
  const result = f.run('1b', { E2E_PARALLEL: undefined, E2E_PORT_BASE: undefined });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const events = f.events();
  const met = ends(events).filter(event => isShared(event.me) && event.others.length > 0);
  assert.ok(met.length >= 2, `two parallelSafe suites must overlap: ${JSON.stringify(events)}`);
  assert.ok(events.every(event => event.others.length <= 1), `never more than two at a time: ${JSON.stringify(events)}`);
  const ports = new Map(starts(events).map(event => [event.me, event.portBase]));
  for (const file of ['test-alone-a-e2e.js', 'test-alone-b-e2e.js']) {
    assert.equal(ports.get(file), null, `${file} runs alone, as today, without E2E_PORT_BASE`);
  }
  // Suites that ran at the same time had port ranges that cannot overlap.
  for (const event of met) {
    const mine = Number(ports.get(event.me));
    for (const other of event.others) {
      const theirs = Number(ports.get(other));
      assert.ok(Number.isInteger(mine) && Number.isInteger(theirs), 'parallel suites get E2E_PORT_BASE');
      assert.ok(Math.abs(mine - theirs) >= 1000, `port ranges ${mine} and ${theirs} overlap`);
    }
  }
  assert.equal(f.receipt('1b').parallel, 2);
});

test('suites outside parallelSafe never run beside another suite', t => {
  const f = fixture(t);
  assert.equal(f.run('1b', { E2E_PARALLEL: '3', WAIT_FOR_PEERS: '2' }).status, 0);
  const events = f.events();
  for (const event of events.filter(e => !isShared(e.me))) {
    assert.deepEqual(event.others, [], `${event.me} saw ${event.others} while it ran`);
  }
  // No shared suite may see an alone suite either.
  for (const event of events) assert.ok(event.others.every(isShared) || !isShared(event.me), JSON.stringify(event));
  assert.ok(ends(events).some(e => isShared(e.me) && e.others.length === 2), 'three at a time when E2E_PARALLEL=3');
});

test('the parallelSafe suites start longest first by listed seconds, ties in manifest order', t => {
  const f = fixture(t);
  // Part 1b keeps its suites (shard 1 still sums to 5 + 5): shared-c lists
  // the most seconds, then shared-a and shared-b tie.
  const listed = { 'test-shared-a-e2e.js': 0.5, 'test-shared-b-e2e.js': 0.5, 'test-shared-c-e2e.js': 2 };
  for (const suite of f.manifest.suites) if (suite.file in listed) suite.meanSeconds = listed[suite.file];
  f.save();
  assert.deepEqual(partSuites(f.manifest, '1b').map(suite => suite.file), SUITES.filter(s => s.shard === 1).slice(1).map(s => s.file));
  const result = f.run('1b', { E2E_PARALLEL: '2', WAIT_FOR_PEER: '300' });
  assert.equal(result.status, 0, result.stderr);
  const shared = starts(f.events()).filter(event => isShared(event.me));
  // Both slots fill in one tick, so the first two start in either order;
  // first in, first out would start shared-a and shared-b and leave shared-c.
  assert.deepEqual(shared.slice(0, 2).map(event => event.me).sort(), ['test-shared-a-e2e.js', 'test-shared-c-e2e.js'], 'longest first, then manifest order');
  assert.equal(shared[2].me, 'test-shared-b-e2e.js');
  assert.deepEqual(f.receipt('1b').runs.map(run => run.file), partSuites(f.manifest, '1b').map(suite => suite.file), 'receipts stay in manifest order');
});

test('E2E_PARALLEL=1 keeps today\'s order and runs one suite at a time', t => {
  const f = fixture(t);
  const result = f.run('1b', { E2E_PARALLEL: '1', E2E_PORT_BASE: undefined, WAIT_FOR_PEER: '300' });
  assert.equal(result.status, 0, result.stderr);
  const events = f.events();
  assert.ok(events.every(event => event.others.length === 0 && (event.ev !== 'start' || event.portBase === null)), JSON.stringify(events));
  assert.deepEqual(starts(events).map(event => event.me), partSuites(f.manifest, '1b').map(suite => suite.file));
  assert.equal(f.receipt('1b').parallel, 1);
});

test('every suite runs exactly once, receipts keep the manifest order and the report accepts them', t => {
  const f = fixture(t);
  for (const part of PARTS) {
    const result = f.run(part, { E2E_PARALLEL: '2' });
    assert.equal(result.status, 0, result.stderr);
    const counts = new Map();
    for (const event of starts(f.events())) counts.set(event.me, (counts.get(event.me) || 0) + 1);
    for (const run of expectedRuns(f.manifest, part)) {
      if (run.kind === 'suite') assert.ok(counts.get(run.file) >= 1, `${run.file} did not run`);
    }
    const receipt = f.receipt(part);
    assert.equal(receipt.status, 'success');
    assert.deepEqual(receipt.runs.map(({ file, kind, iteration }) => ({ file, kind, iteration })), expectedRuns(f.manifest, part));
    assert.equal(starts(f.events()).length, receipt.runs.length, 'one start per execution');
    assert.ok(receipt.runs.every(run => run.code === 0 && run.signal === null && Number.isFinite(run.durationMs)));
  }
  const artifacts = path.join(f.root, 'artifacts');
  for (const part of PARTS) fs.cpSync(path.join(f.root, '.ci-e2e', `shard-${part}`), path.join(artifacts, `e2e-shard-${part}`), { recursive: true });
  const env = { ...process.env, ...Object.fromEntries(PARTS.map(part => [`E2E_${part.toUpperCase()}_RESULT`, 'success'])) };
  const report = aggregateShards({ root: f.root, manifestFile: f.manifestFile, artifactsDir: artifacts, outputDir: path.join(f.root, 'report'), env });
  assert.equal(report.status, 'success');
  // A part's time is its wall time, from its receipt's start to its end, not
  // the sum of its runs: side by side, that sum is larger.
  const receipts = PARTS.map(part => f.receipt(part));
  assert.deepEqual(report.partDurationsMs, receipts.map(receipt => Date.parse(receipt.completedAt) - Date.parse(receipt.startedAt)));
  const sum1b = receipts[1].runs.reduce((total, run) => total + run.durationMs, 0);
  assert.ok(report.partDurationsMs[1] < sum1b, `part 1b ran suites side by side: wall ${report.partDurationsMs[1]} ms, sum of runs ${sum1b} ms`);
  assert.equal((fs.readFileSync(path.join(f.root, 'report/e2e-output.txt'), 'utf8').match(/1 passed, 0 failed/g) || []).length, 5 + 1 + 2 + 1 + 3,
    'every ordinary run is in the combined log; liveness and repeat gate keep their own logs');
});

test('the repeat gate still runs three times after all other suites, one at a time', t => {
  const f = fixture(t);
  assert.equal(f.run('3b', { E2E_PARALLEL: '2' }).status, 0);
  const events = f.events();
  const slide = starts(events).filter(event => event.me === 'test-slideover-1056-e2e.js');
  assert.equal(slide.length, 4, 'one ordinary run and three repeat-gate runs');
  const lastOther = Math.max(...ends(events).filter(event => event.me !== 'test-slideover-1056-e2e.js').map(event => event.at));
  for (const event of slide.slice(1)) {
    assert.ok(event.at >= lastOther, 'repeat-gate runs start after every other suite ended');
    assert.deepEqual(event.others, []);
  }
  const repeatLog = fs.readFileSync(path.join(f.root, '.ci-e2e/shard-3b/slideover-repeat-output.txt'), 'utf8');
  assert.equal((repeatLog.match(/1 passed, 0 failed/g) || []).length, 3);
});

test('the output of each parallel suite stays in one piece in the log and on stdout', t => {
  const f = fixture(t);
  const result = f.run('2b', { E2E_PARALLEL: '2' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(ends(f.events()).every(event => event.others.length === 1), 'both parallelSafe suites of part 2b overlapped');
  const pieces = text => text.split('\n').filter(line => / (first|last) line$/.test(line)).map(line => line.split(' ')[0]);
  for (const text of [f.log('2b'), result.stdout]) {
    const order = pieces(text);
    assert.equal(order.length, 4, text);
    assert.equal(order[0], order[1], `interleaved output: ${order}`);
    assert.equal(order[2], order[3], `interleaved output: ${order}`);
  }
  for (const file of ['test-e2e-playwright.js', 'test-shared-d-e2e.js']) {
    const block = result.stdout.split(`=== E2E SUITE: ${file} ===`)[1].split(`=== E2E SUITE END: ${file} ===`)[0];
    assert.match(block, new RegExp(`${file} first line\\n${file} last line\\n1 passed, 0 failed`));
  }
});

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function gone(pids, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pids.every(pid => !alive(pid))) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

// Kills the process groups of the given group leaders (the runner starts
// each parallel suite as one), so a regressed runner leaves no orphan.
function killGroups(pids) {
  for (const pid of pids) {
    for (const target of [-pid, pid]) { try { process.kill(target, 'SIGKILL'); } catch {} }
  }
}

// shared-a starts a grandchild and then never ends (and may ignore SIGTERM);
// shared-b fails once both run; shared-c must never start.
function failFastFixture(t, ignoreTerm) {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'test-shared-a-e2e.js'), `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    ${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
    const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(ignoreTerm ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" : 'setInterval(() => {}, 1000)')}], { stdio: 'ignore' });
    fs.writeFileSync('pids-a', JSON.stringify([process.pid, grandchild.pid]));
    console.log('shared-a is running');
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(path.join(f.root, 'test-shared-b-e2e.js'), `
    const fs = require('node:fs');
    (function wait() { if (fs.existsSync('pids-a')) { console.log('shared-b fails'); process.exit(7); } setTimeout(wait, 10); })();
  `);
  fs.writeFileSync(path.join(f.root, 'test-shared-c-e2e.js'), "require('node:fs').writeFileSync('incorrectly-ran', 'yes');\n");
  return f;
}

for (const ignoreTerm of [false, true]) {
  test(`fail-fast stops the other parallel suite and its processes${ignoreTerm ? ' even when they ignore SIGTERM' : ''}`, { timeout: 60000 }, async t => {
    const f = failFastFixture(t, ignoreTerm);
    const begin = Date.now();
    // STOP_GRACE_MS is 5 s; a runner that waits for the hanging suite is
    // killed at 20 s instead of holding the test up.
    const result = f.run('1b', { E2E_PARALLEL: '2' }, { timeout: 20000 });
    const pids = JSON.parse(fs.readFileSync(path.join(f.root, 'pids-a'), 'utf8'));
    t.after(() => killGroups(pids));
    assert.equal(result.signal, null, 'the runner must not wait for the hanging suite (killed at the 20 s deadline)');
    assert.notEqual(result.status, 0);
    assert.ok(Date.now() - begin < 20000, 'the runner must not wait for the hanging suite');
    assert.match(result.stderr, /test-shared-b-e2e\.js failed with exit 7/);
    assert.ok(await gone(pids, 2000), `suite and grandchild must be gone: ${pids.filter(alive)}`);
    assert.ok(!fs.existsSync(path.join(f.root, 'incorrectly-ran')), 'no new suite after a failure');
    const receipt = f.receipt('1b');
    assert.equal(receipt.status, 'failure');
    const byFile = new Map(receipt.runs.map(run => [run.file, run]));
    assert.equal(byFile.get('test-shared-b-e2e.js').code, 7);
    assert.equal(byFile.get('test-shared-a-e2e.js').signal, ignoreTerm ? 'SIGKILL' : 'SIGTERM');
    assert.ok(!byFile.has('test-shared-c-e2e.js'));
    assert.match(f.log('1b'), /shared-a is running/, 'the stopped suite keeps its output in the log');
    assert.match(f.log('1b'), /shared-b fails/);
    // The block of the suite that failed says so; the one the runner stopped
    // says STOPPED; neither ends with the marker of a pass.
    assert.match(result.stdout, /=== E2E SUITE: test-shared-b-e2e\.js ===\nshared-b fails\n=== E2E SUITE FAILED: test-shared-b-e2e\.js ===\n/);
    assert.match(result.stdout, /=== E2E SUITE: test-shared-a-e2e\.js ===\nshared-a is running\n=== E2E SUITE STOPPED: test-shared-a-e2e\.js ===\n/);
    assert.doesNotMatch(result.stdout, /=== E2E SUITE END: test-shared-[ab]-e2e\.js ===/);
  });
}

// #1727's memory guard watches parallel suites too: one over the limit is
// stopped, the run fails fast and its neighbour is stopped. The guard reads
// /proc, so it is there on Linux (CI) only.
test('a parallel suite over the memory limit is stopped, and so is its neighbour', { timeout: 60000, skip: !fs.existsSync('/proc/self/status') && 'no /proc on this system' }, async t => {
  const f = fixture(t);
  // Grows ~16 MB every 20 ms and stops on its own at 600 MB with exit 0, so
  // a guard that never fires fails this test instead of taking the machine.
  fs.writeFileSync(path.join(f.root, 'test-shared-a-e2e.js'), `
    require('node:fs').writeFileSync('pid-a', String(process.pid));
    console.log('shared-a grows');
    const b = []; setInterval(() => { b.push(Buffer.alloc(16 * 2 ** 20, 1)); if (b.length * 16 >= 600) { console.log('NOT STOPPED'); process.exit(0); } }, 20);
  `);
  fs.writeFileSync(path.join(f.root, 'test-shared-b-e2e.js'), `
    require('node:fs').writeFileSync('pid-b', String(process.pid));
    console.log('shared-b is running');
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(path.join(f.root, 'test-shared-c-e2e.js'), "require('node:fs').writeFileSync('incorrectly-ran', 'yes');\n");
  t.after(() => killGroups(['pid-a', 'pid-b'].map(file => path.join(f.root, file)).filter(fs.existsSync).map(file => Number(fs.readFileSync(file, 'utf8')))));
  const result = f.run('1b', { E2E_PARALLEL: '2', WAIT_FOR_PEER: '0', E2E_SUITE_RSS_LIMIT_MB: '200' }, { timeout: 20000 });
  assert.equal(result.signal, null, 'the runner must not wait for the neighbour (killed at the 20 s deadline)');
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /NOT STOPPED/, 'the guard never stopped the suite');
  assert.match(result.stderr, /test-shared-a-e2e\.js used \d+ MB, over the 200 MB memory limit/);
  assert.match(f.log('1b'), /over the 200 MB memory limit/, 'the message is in the part log');
  assert.match(result.stdout, /=== E2E SUITE: test-shared-a-e2e\.js ===\nshared-a grows\n\nE2E memory guard: [^\n]*check-assert-playwright-handle[^\n]*\n=== E2E SUITE FAILED: test-shared-a-e2e\.js ===\n/);
  assert.match(result.stdout, /=== E2E SUITE STOPPED: test-shared-b-e2e\.js ===/);
  assert.ok(!fs.existsSync(path.join(f.root, 'incorrectly-ran')), 'no new suite after the guard fired');
  const receipt = f.receipt('1b');
  assert.equal(receipt.status, 'failure');
  assert.match(receipt.error, /over the 200 MB memory limit/);
  const byFile = new Map(receipt.runs.map(run => [run.file, run]));
  assert.equal(byFile.get('test-shared-a-e2e.js').signal, 'SIGKILL');
  assert.equal(byFile.get('test-shared-b-e2e.js').signal, 'SIGTERM');
});

test('an interrupted runner stops every parallel suite and fails', { timeout: 60000 }, async t => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const f = fixture(t);
    for (const file of ['test-shared-a-e2e.js', 'test-shared-b-e2e.js']) {
      fs.writeFileSync(path.join(f.root, file), `
        const fs = require('node:fs');
        process.on('${signal}', () => process.exit(0));
        fs.writeFileSync('pid-' + require('node:path').basename(__filename), String(process.pid));
        setInterval(() => {}, 1000);
      `);
    }
    // The alone suites before them must not hold the test up.
    const child = spawn(process.execPath, [RUNNER], { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'], env: f.env('1b', { E2E_PARALLEL: '2', WAIT_FOR_PEER: '0' }) });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, sig) => resolve({ code, sig })); });
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.resume();
    const stdoutText = exit.then(() => Buffer.concat(out).toString('utf8'));
    const pidFiles = ['pid-test-shared-a-e2e.js', 'pid-test-shared-b-e2e.js'].map(file => path.join(f.root, file));
    const until = Date.now() + 15000;
    while (!pidFiles.every(file => fs.existsSync(file) && fs.readFileSync(file, 'utf8'))) {
      assert.ok(Date.now() < until, 'both parallel suites must start');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const pids = pidFiles.map(file => Number(fs.readFileSync(file, 'utf8')));
    t.after(() => killGroups(pids));
    assert.ok(child.kill(signal));
    // A runner that does not stop its suites never exits by itself.
    const deadline = setTimeout(() => child.kill('SIGKILL'), 20000);
    const result = await exit;
    clearTimeout(deadline);
    assert.equal(result.sig, null, 'the runner exits by itself (not killed at the 20 s deadline)');
    assert.notEqual(result.code, 0, 'a cancelled runner never reports success');
    assert.ok(await gone(pids, 2000), 'both suites stopped');
    const receipt = f.receipt('1b');
    assert.equal(receipt.status, 'failure');
    const stopped = receipt.runs.filter(run => run.file.startsWith('test-shared-'));
    assert.equal(stopped.length, 2);
    assert.ok(stopped.every(run => run.signal === signal && run.code !== 0), JSON.stringify(stopped));
    const stdout = await stdoutText;
    for (const file of ['test-shared-a-e2e.js', 'test-shared-b-e2e.js']) {
      assert.ok(stdout.includes(`=== E2E SUITE STOPPED: ${file} ===`), `${file} is marked STOPPED: ${stdout}`);
      assert.ok(!stdout.includes(`=== E2E SUITE END: ${file} ===`) && !stdout.includes(`=== E2E SUITE FAILED: ${file} ===`), stdout);
    }
  }
});
