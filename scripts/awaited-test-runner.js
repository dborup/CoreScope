/* scripts/awaited-test-runner.js (#2015)
 *
 * A tiny test() runner for unit files that mix sync and async tests.
 * A sync test is counted at once. An async test (its function returns a
 * promise) is counted when that promise settles, and finish() waits for every
 * one of them before it prints the summary and exits. A failure after the
 * first `await` is therefore always seen, and no fixed timer decides when the
 * file ends. A test that never settles fails after `limitMs`, with its name:
 * without that, Node runs out of work and exits 0 before the summary.
 */
'use strict';

function createRunner(log, limitMs = 60000) {
  const out = log || console.log;
  const pending = [];
  const open = new Set();
  const state = { passed: 0, failed: 0 };
  const ok = (name) => { state.passed++; out(`  ✅ ${name}`); };
  const bad = (name, e) => { state.failed++; out(`  ❌ ${name}: ${e && e.message}`); };

  function test(name, fn) {
    let r;
    try { r = fn(); } catch (e) { bad(name, e); return; }
    if (r && typeof r.then === 'function') {
      const run = { name };
      open.add(run);
      // Past the limit the test has been counted as failed: no second count.
      const settle = (count) => { if (open.delete(run)) count(); };
      pending.push(r.then(() => settle(() => ok(name)), (e) => settle(() => bad(name, e))));
    } else ok(name);
  }

  // Waits for every async test, prints the summary, returns the exit code.
  async function finish() {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, limitMs, true); });
    // A test body may start more tests; wait until nothing new is pending.
    for (let n = -1; n !== pending.length;) {
      n = pending.length;
      if (await Promise.race([Promise.all(pending), late]) === true) break;
    }
    clearTimeout(timer);
    for (const run of open) { open.delete(run); bad(run.name, new Error(`did not end within ${limitMs} ms`)); }
    out(`\n${state.passed} passed, ${state.failed} failed\n`);
    return state.failed ? 1 : 0;
  }

  return { test, finish, state };
}

module.exports = { createRunner };
