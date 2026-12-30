/* test-check-async-tests-awaited.js (#2015)
 * The check finds a file that gives an async test to a runner that does not
 * wait, and leaves good files alone. Also: the real unit files pass the check,
 * and the shared runner waits.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findProblems } = require('./scripts/check-async-tests-awaited');
const { createRunner } = require('./scripts/awaited-test-runner');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  let r;
  try { r = fn(); } catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); return; }
  if (r && r.then) pending.push(r.then(() => { passed++; console.log(`  ✅ ${name}`); }, (e) => { failed++; console.log(`  ❌ ${name}: ${e.message}`); }));
  else { passed++; console.log(`  ✅ ${name}`); }
}

const BAD = `
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failed++; }
}
test('first', async () => { await null; throw new Error('late'); });
process.exit(failed ? 1 : 0);
`;
const GOOD_AWAIT = `
async function test(name, fn) {
  try { await fn(); passed++; } catch (e) { failed++; }
}
test('first', async () => { await null; });
`;
const GOOD_THEN = `
function test(name, fn) {
  const r = fn();
  if (r && typeof r.then === 'function') return r.then(() => {}, () => {});
}
test('first', async () => { await null; });
`;
const GOOD_SYNC = `
function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; } }
test('config arrives async (title mentions async)', () => { assert.ok(true); });
// test('commented out', async () => {});
const note = "test('in a string', async () => {})";
`;
const GOOD_MODULE = `
const { test } = require('node:test');
test('first', async () => { await null; });
`;

test('a sync runner given an async test is reported, with its line', () => {
  const p = findProblems(BAD);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].runner, 'test');
  assert.strictEqual(p[0].line, 6);
});
test('a runner that awaits fn() is left alone', () => assert.deepStrictEqual(findProblems(GOOD_AWAIT), []));
test('a runner that .then()s fn() is left alone', () => assert.deepStrictEqual(findProblems(GOOD_THEN), []));
test('sync tests whose title says "async", comments and strings are left alone', () => assert.deepStrictEqual(findProblems(GOOD_SYNC), []));
test('a runner from a module is left alone', () => assert.deepStrictEqual(findProblems(GOOD_MODULE), []));
test('a helper that does not call its second parameter is not a runner', () => {
  assert.deepStrictEqual(findProblems("function test(name, fn) { return name; }\ntest('x', async () => {});"), []);
});

test('the command line: bad file exits 1 and names the file, good file exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'async-check-'));
  try {
    const bad = path.join(dir, 'test-bad.js'), good = path.join(dir, 'test-good.js');
    fs.writeFileSync(bad, BAD);
    fs.writeFileSync(good, GOOD_AWAIT);
    const script = path.join(__dirname, 'scripts', 'check-async-tests-awaited.js');
    const rb = spawnSync(process.execPath, [script, bad], { encoding: 'utf8' });
    assert.strictEqual(rb.status, 1);
    assert.ok(rb.stderr.includes('test-bad.js:6'), rb.stderr);
    const rg = spawnSync(process.execPath, [script, good], { encoding: 'utf8' });
    assert.strictEqual(rg.status, 0, rg.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('every unit file listed in test-all.sh passes the check', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'check-async-tests-awaited.js')], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
});

test('test-all.sh runs the check', () => {
  assert.ok(/check-async-tests-awaited\.js/.test(fs.readFileSync(path.join(__dirname, 'test-all.sh'), 'utf8')));
});

test('the shared runner waits for an async test that fails late', async () => {
  const lines = [];
  const r = createRunner((l) => lines.push(l));
  r.test('sync ok', () => {});
  r.test('late failure', async () => { await new Promise((res) => setTimeout(res, 40)); throw new Error('boom'); });
  r.test('late ok', async () => { await new Promise((res) => setTimeout(res, 20)); });
  const code = await r.finish();
  assert.strictEqual(code, 1);
  assert.deepStrictEqual([r.state.passed, r.state.failed], [2, 1]);
  assert.ok(lines.some((l) => l.includes('late failure: boom')));
});

Promise.all(pending).then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
