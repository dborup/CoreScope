/* scripts/unit-test-guard.js (#2001)
 *
 * Preloaded by test-all.sh for every unit test file:
 *   node --require ./scripts/unit-test-guard.js test-x.js
 *
 * Many unit files run their tests in an async loop started from the top of
 * the file, e.g. `(async () => { for (const t of tests) await t(); })()` or
 * `main().catch(...)`. When one awaited step never settles, Node runs out of
 * work and exits 0: the file looked green although that test and every test
 * after it never ran.
 *
 * The guard watches the promises that the file's own top-level code starts
 * directly: the promise of an async function called from the top level, and
 * a `.then`/`.catch`/`Promise.all` made at the top level. If Node runs out of
 * work while one of them is still pending, the file did not reach its end:
 * the guard prints where that promise was started and sets exit code 1.
 *
 * It leaves alone:
 * - a file that ends normally (every watched promise settled);
 * - a file that calls process.exit() itself: its code is kept as it is;
 * - a file that already exits non-zero (failed tests, a thrown error);
 * - promises made deeper down, e.g. a fake fetch that a test leaves pending
 *   on purpose inside the code under test.
 *
 * A file that leaves such a promise pending on purpose (events.once for an
 * event that never comes, a race's loser with a .then) and then ends turns
 * red too: make the promise inside a test, or end with process.exit().
 *
 * Cost: a 7-frame stack capture per promise made while the file's top-level
 * code runs (stopped on the first tick after it), and one Map lookup per
 * settled promise while a watched promise is pending.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { promiseHooks } = require('v8');

const MAIN = mainFile();
const LOADER = 'node:internal/modules/';

// The file as a stack frame names it: Node resolves symlinks, so a path
// through one (macOS: /tmp, /var) would match no frame and guard nothing.
function mainFile() {
  if (!process.argv[1]) return null;
  const file = path.resolve(process.argv[1]);
  try { return fs.realpathSync(file); } catch { return file; }
}

// promise -> "file:line" where the top-level code started it
const watched = new Map();
let explicitExit = false;
let stopInit = null;
let stopSettled = null;

function frames() {
  const prepare = Error.prepareStackTrace;
  const limit = Error.stackTraceLimit;
  // the init hook, a builtin such as Promise.all or .then, up to two frames
  // of the file and the CommonJS loader frame under its top-level code
  Error.stackTraceLimit = 7;
  Error.prepareStackTrace = (_, callSites) => callSites;
  const holder = {};
  Error.captureStackTrace(holder, frames);
  const callSites = holder.stack;
  Error.prepareStackTrace = prepare;
  Error.stackTraceLimit = limit;
  return Array.isArray(callSites) ? callSites.slice(1) : [];
}

// Index of the main file's top-level frame (the one the CommonJS loader
// calls), or -1.
function topLevelIndex(callSites) {
  for (let i = 0; i + 1 < callSites.length; i++) {
    const next = callSites[i + 1].getFileName() || '';
    if (callSites[i].getFileName() === MAIN && next.startsWith(LOADER)) return i;
  }
  return -1;
}

function onInit(promise) {
  const callSites = frames();
  if (!callSites.length) return;
  // `new Promise(...)`: skipped, whoever awaits it is watched instead.
  if (callSites[0].isConstructor() && !callSites[0].getFileName()) return;
  // Builtins that made it (.then, .catch, Promise.all) have no file.
  let first = 0;
  while (first < callSites.length && !callSites[first].getFileName()) first++;
  const top = topLevelIndex(callSites);
  // top - first 0: made by the top-level code itself, e.g.
  //   Promise.all(pending).then(summary)
  // top - first 1: made by a function the top-level code called, e.g. the
  //   promise of `(async () => { for (const t of tests) await t(); })()`
  if (top < 0 || top - first > 1) return;
  // Name the async function when it is in the file, else the top-level line.
  const site = callSites[first].getFileName() === MAIN ? callSites[first] : callSites[top];
  watched.set(promise, path.basename(MAIN) + ':' + site.getLineNumber());
}

function onSettled(promise) {
  if (watched.delete(promise) && watched.size === 0 && stopInit === null && stopSettled) {
    stopSettled();
    stopSettled = null;
  }
}

if (MAIN) {
  stopInit = promiseHooks.onInit(onInit);
  stopSettled = promiseHooks.onSettled(onSettled);
  // The first tick after the main file's top-level code has run.
  process.nextTick(() => {
    stopInit();
    stopInit = null;
    if (watched.size === 0 && stopSettled) { stopSettled(); stopSettled = null; }
  });
}

const realExit = process.exit;
process.exit = function exit() {
  explicitExit = true;
  return realExit.apply(this, arguments);
};

process.on('exit', (code) => {
  if (explicitExit || code !== 0 || watched.size === 0) return;
  const sites = [...new Set(watched.values())].join(', ');
  process.stderr.write(
    '\n❌ ' + path.basename(MAIN) + ' did not reach its end: Node ran out of work while ' +
    'a step started at ' + sites + ' was still waiting on a promise that never settled. ' +
    'The test that hung and every test after it did not run (unit-test-guard, #2001).\n');
  process.exitCode = 1;
});
