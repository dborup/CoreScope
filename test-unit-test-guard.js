/* test-unit-test-guard.js (#2001)
 *
 * Self-test for scripts/unit-test-guard.js, the preload test-all.sh starts
 * every unit file with. Each case is a small file run as test-all.sh runs a
 * unit file: `node --require scripts/unit-test-guard.js <file>`.
 *
 * - A step that never settles, in the first, a middle or the last test, makes
 *   the file red, also with Promise.all(...).then(...) and main().catch(...).
 * - A file that ends normally stays green, also with an open timer or server
 *   it closes, a fake left pending on purpose inside a test, and a top-level
 *   `new Promise` nobody awaits.
 * - A rejected promise and a file's own exit code are left as they are.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const GUARD = path.join(__dirname, 'scripts', 'unit-test-guard.js');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-test-guard-'));
const HUNG = 'did not reach its end';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// A unit file in the usual shape: tests run one after another in an async
// loop started at the top level. `steps` are the bodies of its tests.
function loopFile(steps) {
  return [
    'const tests = [',
    ...steps.map((body, i) => `  ['t${i}', async () => { ${body} }],`),
    '];',
    '(async () => {',
    '  for (const [name, fn] of tests) { await fn(); console.log("ran " + name); }',
    '  console.log("summary: all ran");',
    '})();',
    '',
  ].join('\n');
}

// The line of loopFile's `(async () => {`, which the guard names.
const loopLine = (steps, before = 0) => before + steps + 3;

const OK = 'await new Promise((r) => setTimeout(r, 5));';
const HANG = 'await new Promise(() => {});';

function run(name, body) {
  const file = path.join(DIR, name);
  fs.writeFileSync(file, body);
  const r = spawnSync(process.execPath, ['--require', GUARD, file], { cwd: DIR, encoding: 'utf8', timeout: 30000 });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

function assertRed(r, name, line) {
  assert.strictEqual(r.status, 1, 'exit ' + r.status + '\n' + r.out + r.err);
  assert(r.err.includes(HUNG), 'no guard message:\n' + r.err);
  assert(r.err.includes(name + ':' + line), 'message does not name ' + name + ':' + line + ':\n' + r.err);
  assert(!r.out.includes('summary'), 'the summary must not have printed:\n' + r.out);
}

function assertGreen(r) {
  assert.strictEqual(r.status, 0, 'exit ' + r.status + '\n' + r.out + r.err);
  assert(!r.err.includes(HUNG), 'guard fired on a file that ended:\n' + r.err);
}

try {
  console.log('a step that never settles turns the file red');

  test('a file reached through a symlinked folder, or itself a symlink', () => {
    const real = path.join(DIR, 'real');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'linked.js'), loopFile([HANG, OK]));
    fs.symlinkSync(real, path.join(DIR, 'link'));
    fs.symlinkSync(path.join(real, 'linked.js'), path.join(DIR, 'link.js'));
    for (const file of [path.join(DIR, 'link', 'linked.js'), path.join(DIR, 'link.js')]) {
      const r = spawnSync(process.execPath, ['--require', GUARD, file], { cwd: DIR, encoding: 'utf8', timeout: 30000 });
      assertRed({ status: r.status, out: r.stdout, err: r.stderr }, 'linked.js', loopLine(2));
    }
  });

  test('hang in the first test: exit 1, nothing after it ran', () => {
    const r = run('hang-first.js', loopFile([HANG, OK, OK]));
    assertRed(r, 'hang-first.js', loopLine(3));
    assert(!r.out.includes('ran t'), r.out);
  });

  test('hang in a middle test: exit 1, the tests before it ran, the ones after did not', () => {
    const r = run('hang-middle.js', loopFile([OK, HANG, OK]));
    assertRed(r, 'hang-middle.js', loopLine(3));
    assert(r.out.includes('ran t0') && !r.out.includes('ran t1') && !r.out.includes('ran t2'), r.out);
  });

  test('hang in the last test: exit 1, no summary', () => {
    const r = run('hang-last.js', loopFile([OK, OK, HANG]));
    assertRed(r, 'hang-last.js', loopLine(3));
    assert(r.out.includes('ran t1') && !r.out.includes('ran t2'), r.out);
  });

  test('a test that hangs before its first await (in the loop\'s first tick): exit 1', () => {
    const r = run('hang-sync-start.js', loopFile(['return new Promise(() => {});', OK]));
    assertRed(r, 'hang-sync-start.js', loopLine(2));
  });

  test('Promise.all(pending).then(summary) with one test that hangs: exit 1', () => {
    const r = run('hang-all.js', [
      'const pending = [];',
      'function test(name, fn) { pending.push((async () => { await fn(); console.log("ran " + name); })()); }',
      `test('a', async () => { ${OK} });`,
      `test('b', async () => { ${HANG} });`,
      'Promise.all(pending).then(() => console.log("summary"));',
      '',
    ].join('\n'));
    assertRed(r, 'hang-all.js', 5);
    assert(r.out.includes('ran a'), r.out);
  });

  test('async function main() with main().catch(...): a hang is exit 1', () => {
    const r = run('hang-main.js', [
      'async function main() {',
      `  ${OK}`,
      `  ${HANG}`,
      '  console.log("summary");',
      '}',
      'main().catch((e) => { console.error(e); process.exit(1); });',
      '',
    ].join('\n'));
    assertRed(r, 'hang-main.js', 6);
  });

  test('a hang while a timer is open: red once the timer has fired and nothing is left', () => {
    const r = run('hang-timer.js', 'setTimeout(() => console.log("timer fired"), 30);\n' + loopFile([HANG]));
    assert(r.out.includes('timer fired'), r.out);
    assert.strictEqual(r.status, 1, r.out + r.err);
    assert(r.err.includes(HUNG), r.err);
  });

  test('a hang while a server is open: red once the server is closed', () => {
    const sock = path.join(DIR, 'hang.sock');
    const r = run('hang-server.js', [
      'const http = require("http");',
      'const server = http.createServer((q, s) => s.end("ok"));',
      `server.listen(${JSON.stringify(sock)});`,
      'setTimeout(() => server.close(() => console.log("server closed")), 30);',
      loopFile([HANG]),
    ].join('\n'));
    assert(r.out.includes('server closed'), r.out + r.err);
    assert.strictEqual(r.status, 1, r.out + r.err);
    assert(r.err.includes(HUNG), r.err);
  });

  console.log('a file that ends normally stays green');

  test('every test ends: exit 0, summary printed', () => {
    const r = run('normal.js', loopFile([OK, OK, OK]));
    assertGreen(r);
    assert(r.out.includes('summary: all ran'), r.out);
  });

  test('a file with no async code at all: exit 0', () => {
    assertGreen(run('sync.js', 'require("assert").strictEqual(1 + 1, 2);\nconsole.log("done");\n'));
  });

  test('a timer left open by a test: exit 0 after it fires', () => {
    const r = run('open-timer.js', loopFile(['setTimeout(() => console.log("late timer"), 50);', OK]));
    assertGreen(r);
    assert(r.out.includes('summary') && r.out.includes('late timer'), r.out);
  });

  test('a server the tests open, ask and close: exit 0', () => {
    const sock = path.join(DIR, 'ok.sock');
    const r = run('open-server.js', [
      'const http = require("http");',
      'const server = http.createServer((q, s) => s.end("pong"));',
      'const tests = [',
      `  async () => { await new Promise((r) => server.listen(${JSON.stringify(sock)}, r)); },`,
      `  async () => { const body = await new Promise((r) => http.get({ socketPath: ${JSON.stringify(sock)}, path: "/" }, (res) => { let b = ""; res.on("data", (d) => b += d); res.on("end", () => r(b)); })); if (body !== "pong") throw new Error(body); },`,
      '  async () => { await new Promise((r) => server.close(r)); },',
      '];',
      '(async () => { for (const t of tests) await t(); console.log("summary"); })();',
      '',
    ].join('\n'));
    assertGreen(r);
    assert(r.out.includes('summary'), r.out);
  });

  test('a fake left pending on purpose inside the code under test: exit 0', () => {
    const r = run('pending-fake.js', loopFile([
      'const never = () => new Promise(() => {}); async function load() { await never(); } load();',
      OK,
    ]));
    assertGreen(r);
    assert(r.out.includes('summary'), r.out);
  });

  test('a top-level `new Promise` nobody awaits that never settles: exit 0', () => {
    const r = run('pending-top.js', 'let open; const gate = new Promise((r) => { open = r; });\n' + loopFile([OK]));
    assertGreen(r);
  });

  test('Promise.all(pending).then(summary) where every test ends: exit 0', () => {
    const r = run('all-ok.js', [
      'const pending = [];',
      'function test(fn) { pending.push(fn()); }',
      `test(async () => { ${OK} }); test(async () => { ${OK} });`,
      'Promise.all(pending).then(() => console.log("summary"));',
      '',
    ].join('\n'));
    assertGreen(r);
    assert(r.out.includes('summary'), r.out);
  });

  console.log('rejections and a file\'s own exit code are kept');

  test('a rejected test caught by the runner: the file\'s exit code 1, no guard message', () => {
    const r = run('reject-caught.js', [
      'let failed = 0;',
      'const tests = [async () => { throw new Error("boom"); }, async () => {}];',
      '(async () => {',
      '  for (const t of tests) { try { await t(); } catch (e) { failed++; console.log("failed: " + e.message); } }',
      '  console.log("summary");',
      '  process.exitCode = failed ? 1 : 0;',
      '})();',
      '',
    ].join('\n'));
    assert.strictEqual(r.status, 1, r.out + r.err);
    assert(r.out.includes('failed: boom') && r.out.includes('summary'), r.out);
    assert(!r.err.includes(HUNG), r.err);
  });

  test('an unhandled rejection: Node\'s exit 1 and its error, no guard message', () => {
    const r = run('reject-unhandled.js', loopFile([OK, 'throw new Error("unhandled boom");', OK]));
    assert.strictEqual(r.status, 1, r.out + r.err);
    assert(r.err.includes('unhandled boom'), r.err);
    assert(!r.err.includes(HUNG), r.err);
  });

  test('process.exit(3) from a file whose loop is still running: exit 3', () => {
    const r = run('own-exit-3.js', loopFile([OK, 'process.exit(3);', OK]));
    assert.strictEqual(r.status, 3, r.out + r.err);
    assert(!r.err.includes(HUNG), r.err);
  });

  test('process.exit(0) from a file whose loop is still running: exit 0 is kept', () => {
    const r = run('own-exit-0.js', [
      'setTimeout(() => process.exit(0), 30);',
      loopFile([HANG]),
    ].join('\n'));
    assertGreen(r);
  });

  test('process.exitCode = 2 and a hang: exit 2 is kept', () => {
    const r = run('own-exitcode.js', 'process.exitCode = 2;\n' + loopFile([HANG]));
    assert.strictEqual(r.status, 2, r.out + r.err);
  });

  test('a file\'s own beforeExit guard still decides: its exit 1 and message', () => {
    const r = run('own-before-exit.js', [
      'process.on("beforeExit", () => { console.error("own guard: unfinished"); process.exit(1); });',
      loopFile([HANG]),
    ].join('\n'));
    assert.strictEqual(r.status, 1, r.out + r.err);
    assert(r.err.includes('own guard: unfinished'), r.err);
  });

  console.log('test-all.sh starts every file with the guard');

  test('run() in test-all.sh preloads scripts/unit-test-guard.js', () => {
    const src = fs.readFileSync(path.join(__dirname, 'test-all.sh'), 'utf8');
    const body = src.slice(src.indexOf('run() {'), src.indexOf('\n}\n', src.indexOf('run() {')));
    assert(/node --require "\$GUARD" "\$1"/.test(body), 'run() must start each file as node --require "$GUARD" "$1":\n' + body);
    // absolute: a forked child inherits --require and may run in another folder
    assert(/^GUARD="\$\(pwd\)\/scripts\/unit-test-guard\.js"$/m.test(src), 'GUARD must be the absolute path of scripts/unit-test-guard.js');
  });
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
