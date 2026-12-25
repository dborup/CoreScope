#!/usr/bin/env node
/*
 * scripts/test-check-assert-playwright-handle.js — gates
 * scripts/check-assert-playwright-handle.js (#1727).
 *
 * Each case writes one small file to a temp directory and lints that
 * directory: the bad examples must be named by file:line with what to
 * write instead, the good ones must pass.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-assert-playwright-handle-test-'));
const lintPath = path.join(__dirname, 'check-assert-playwright-handle.js');
let pass = 0, fail = 0;

function check(name, cond, info) {
  if (cond) { console.log('PASS', name); pass++; }
  else { console.error('FAIL', name, info || ''); fail++; }
}

function lint(name, content) {
  for (const f of fs.readdirSync(tmp)) fs.unlinkSync(path.join(tmp, f));
  fs.writeFileSync(path.join(tmp, name), content);
  return spawnSync(process.execPath, [lintPath, '--dir', tmp], { encoding: 'utf8' });
}

// [name, source, line the violation must be reported on]
const BAD = [
  ['element handle, one line', "assert.equal(await page.$('#x'), null);\n", 1],
  ['strictEqual with a message', "\nassert.strictEqual(await p.page.$(SEL), null, 'a badge without an active link');\n", 2],
  ['assert.strict.equal', "assert.strict.equal(await page.$('#x'), null);\n", 1],
  ['handle as the expected argument', "assert.equal(null, await page.$('#x'));\n", 1],
  ['handle in parentheses', "assert.equal((await page.$('#x')), null);\n", 1],
  ['$$ handles with deepEqual', "assert.deepEqual(await page.$$('.row'), []);\n", 1],
  ['waitForSelector', "assert.equal(await page.waitForSelector('#x', { state: 'detached' }), null);\n", 1],
  ['call over several lines', "assert.strictEqual(\n  await page.$(SEL),\n  null,\n  'msg');\n", 1],
  ['handle kept in a variable', "async function f() {\n  const h = await page.$('#x');\n  assert.equal(h, null, 'msg');\n}\n", 3],
  ['response kept in a variable', "async function f() {\n  const res = await page.goto(url);\n  assert.deepStrictEqual(res, expected);\n}\n", 3],
  ['page kept in a variable', "async function f() {\n  const second = await context.newPage();\n  assert.notStrictEqual(second, page);\n}\n", 3],
  ['locator compared', "assert.equal(page.locator('#x'), null);\n", 1],
  ['locator through a chain, in a variable', "function f() {\n  const row = page.locator('.r').filter({ hasText: 'a' }).first();\n  assert.equal(row, null);\n}\n", 3],
  ['getByRole locator', "assert.notEqual(page.getByRole('button'), null);\n", 1],
  ['handle reassigned later in the block', "async function f() {\n  let h;\n  h = await page.$('#x');\n  assert.equal(h, null);\n}\n", 4],
  ['handle assigned in a retry loop, compared after it', "async function f() {\n  let h = null;\n  for (let i = 0; i < 3; i++) {\n    h = await page.$('#x');\n    if (h) break;\n  }\n  assert.equal(h, null);\n}\n", 7],
  ['handle assigned in a try block, compared after it', "async function f() {\n  let h;\n  try {\n    h = await page.$('#x');\n  } catch (e) {}\n  assert.equal(h, null);\n}\n", 6],
  ['waitForSelector(...).catch(() => null)', "async function f() {\n  const h = await page.waitForSelector('#x', { timeout: 500 }).catch(() => null);\n  assert.equal(h, null);\n}\n", 3],
];

const GOOD = [
  ['count of a locator', "assert.equal(await page.locator('#x').count(), 0, 'msg');\n"],
  ['boolean from a handle', "assert.equal(await page.$('#x') === null, true);\n"],
  ['assert() with a boolean', "assert(await page.$('#x') === null, 'msg');\n"],
  ['assert.ok of a handle', "assert.ok(await page.$('#x'));\n"],
  ['$eval value', "assert.equal(await page.$eval('#x', e => e.textContent), 'hi');\n"],
  ['$$eval value', "assert.equal(await page.$$eval('.r', l => l.length), 0);\n"],
  ['evaluate value', "assert.deepEqual(await page.evaluate(() => [1]), [1]);\n"],
  ['a field of a response', "async function f() {\n  const res = await page.goto(url);\n  assert.equal(res.status(), 200);\n}\n"],
  ['a value read through a handle', "async function f() {\n  const h = await page.$('#x');\n  assert.equal(await h.textContent(), 'a');\n}\n"],
  ['a locator method result', "assert.equal(await page.locator('#x').first().isVisible(), false);\n"],
  ['the same name in another function', "async function a() {\n  const h = await page.$('#x');\n  use(h);\n}\nfunction b(h) {\n  assert.equal(h, null);\n}\n"],
  ['a name declared and assigned in another function', "async function a() {\n  let h;\n  h = await page.$('#x');\n  use(h);\n}\nfunction b(h) {\n  assert.equal(h, null);\n}\n"],
  ['a value promise with .catch', "assert.equal(await page.textContent('#x').catch(() => null), null);\n"],
  ['a variable overwritten by a value', "async function f() {\n  let v = await page.$('#x');\n  v = await v.textContent();\n  assert.equal(v, 'a');\n}\n"],
  ['method names from Object.prototype', "assert.strictEqual(x.toString(), 'a');\nassert.equal(o.constructor(), 1);\nassert.equal(o.hasOwnProperty('k'), true);\n"],
  ['a page number in a unit test', "assert.equal(page, 3);\nassert.equal(state.page, 2);\n"],
  ['inside a string and comments', "const doc = \"assert.equal(await page.$(X), null)\";\n// assert.equal(await page.$(X), null)\n/* assert.strictEqual(await page.$(Y), null) */\nconst t = `assert.equal(await page.$(${'Z'}), null)`;\n"],
  ['a regex with parentheses before a handle check is still parsed', "const re = /\\(x/;\nassert.equal(await page.locator('#x').count(), 0);\n"],
];

try {
  for (const [name, src, line] of BAD) {
    const r = lint('bad.js', src);
    check('bad: ' + name + ' -> exit 1', r.status === 1, 'status=' + r.status + ' ' + r.stderr + r.stdout);
    check('bad: ' + name + ' -> names bad.js:' + line, new RegExp('bad\\.js:' + line + '\\b').test(r.stderr), r.stderr);
  }
  for (const [name, src] of GOOD) {
    const r = lint('good.js', src);
    check('good: ' + name + ' -> exit 0', r.status === 0, 'status=' + r.status + ' ' + r.stderr);
  }

  // The message says what to write instead.
  let r = lint('bad.js', "assert.equal(await page.$('#x'), null);\n");
  check('fix text names locator(...).count()', /locator\(.*\)\.count\(\)/.test(r.stderr), r.stderr);
  r = lint('bad.js', "async function f() {\n  const res = await page.goto(url);\n  assert.deepStrictEqual(res, expected);\n}\n");
  check('fix text for a response names a field such as status()', /status\(\)/.test(r.stderr), r.stderr);

  // A regex literal holding an unbalanced paren must not hide a later violation.
  r = lint('bad.js', "const re = /\\(/;\nassert.equal(await page.$('#x'), null);\n");
  check('regex literal with a paren does not hide a violation', r.status === 1 && /bad\.js:2\b/.test(r.stderr), r.stderr);

  // Its own self-test and node_modules are not scanned; .mjs/.cjs are.
  for (const f of fs.readdirSync(tmp)) fs.unlinkSync(path.join(tmp, f));
  fs.mkdirSync(path.join(tmp, 'node_modules'));
  fs.writeFileSync(path.join(tmp, 'node_modules', 'x.js'), "assert.equal(await page.$('#x'), null);\n");
  r = spawnSync(process.execPath, [lintPath, '--dir', tmp], { encoding: 'utf8' });
  check('node_modules is skipped', r.status === 0, r.stderr);
  fs.writeFileSync(path.join(tmp, 'a.mjs'), "assert.equal(await page.$('#x'), null);\n");
  r = spawnSync(process.execPath, [lintPath, '--dir', tmp], { encoding: 'utf8' });
  check('.mjs is scanned', r.status === 1 && /a\.mjs:1\b/.test(r.stderr), r.stderr);
  fs.rmSync(path.join(tmp, 'node_modules'), { recursive: true });

  r = spawnSync(process.execPath, [lintPath, '--dir', path.join(tmp, 'missing')], { encoding: 'utf8' });
  check('missing directory -> exit 2', r.status === 2, 'status=' + r.status);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
