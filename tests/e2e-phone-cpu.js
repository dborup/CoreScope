/* tests/e2e-phone-cpu.js — the CPU throttle for an E2E perf budget that
 * stands for "a phone 4x slower than the reference machine" (#1002).
 *
 * CDP's Emulation.setCPUThrottlingRate multiplies the host's own speed, so a
 * plain 4x on a CI runner (itself about 3-4x slower than the machine the
 * budgets were set on) emulates a phone 12-16x slower. Here the rate is
 * taken relative to the reference machine: a fixed CPU workload is timed
 * unthrottled in the host's browser, and
 *
 *   rate   = max(1, PHONE_SLOWDOWN x REFERENCE_MS / host ms)
 *   budget = budget x max(1, (host ms / REFERENCE_MS) / PHONE_SLOWDOWN)
 *
 * so a host slower than that phone runs unthrottled and its budget grows by
 * the same factor. Budgets themselves do not change; callers log the
 * returned line (factor, rate) with their result.
 *
 * No suite uses it at present. The owner decided on 2026-12-02 (#1069 F1)
 * that the #1002 perf budgets (M2 comparison, M3 choropleth) are asserted at
 * a plain 4x CPU throttle (setCPUThrottlingRate rate 4) with unscaled
 * budgets, so both suites throttle directly. The module is kept unchanged
 * for any suite that wants a host-relative throttle.
 */
'use strict';

const PHONE_SLOWDOWN = 4;
// referenceWork() on the reference machine (arm64, headless Chromium), best
// of 5; the value #1002 M3 measured.
const REFERENCE_MS = 28;

function referenceWork() {
  const t = performance.now();
  let acc = 0;
  const out = new Array(4096);
  for (let i = 0; i < 4000000; i++) { const p = [i * 1e-5, Math.sin(i) * 1e-3]; out[i & 4095] = p; acc += p[0] * p[1]; }
  return performance.now() - t + (acc > 1e99 ? 1 : 0);
}

/** Times referenceWork() in `page` (best of 7, unthrottled) and returns
 *  {hostMs, factor, rate, scale(budgetMs), line}. */
async function phoneCpu(page) {
  const hostMs = await page.evaluate((src) => {
    const work = new Function('return (' + src + ')();');
    const r = [];
    for (let i = 0; i < 7; i++) r.push(work());
    return r.sort((a, b) => a - b)[0];
  }, referenceWork.toString());
  const factor = hostMs / REFERENCE_MS;
  const rate = Math.max(1, PHONE_SLOWDOWN / factor);
  const grow = Math.max(1, factor / PHONE_SLOWDOWN);
  return {
    hostMs, factor, rate,
    scale: (ms) => ms * grow,
    line: `host: reference work ${hostMs.toFixed(1)} ms (reference machine ${REFERENCE_MS} ms, factor ${factor.toFixed(2)}): CPU throttle ${rate.toFixed(2)}x`,
  };
}

module.exports = { phoneCpu, PHONE_SLOWDOWN, REFERENCE_MS };
