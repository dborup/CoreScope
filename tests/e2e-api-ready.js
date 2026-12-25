'use strict';
/* Waits until a server endpoint that is built lazily or warms up after a
 * start answers with data (#1694 review F1).
 *
 * The browser suites of one CI job share one freshly started server, and
 * since #1694 a shard runs as two jobs, so a suite cannot count on an
 * earlier suite having warmed it. Right after a start some endpoints answer
 * "not yet" first:
 *   - /api/analytics/distance: 202 {"status":"building"} + Retry-After while
 *     its lazy index builds (#1011; the first request starts the build);
 *   - the analytics recomputers: 503 + Retry-After during the warm-up
 *     (#1659), and the path index: 503 "index loading" (#1008).
 * The page shows a retry state for those answers and draws the data only
 * after its retry, so a suite that walks the page right away sees the
 * retry state. A suite calls getReady first, then opens the page.
 *
 * getReady(base, path, { ready, timeoutMs, intervalMs }) GETs base + path
 * until it answers 200 and ready(body) is true, and returns the body text.
 * ready defaults to "any 200 that is not a building answer". It polls every
 * intervalMs (200) and fails after timeoutMs (60 s) with the last answer.
 *
 * waitForAnalytics(base) waits for the analytics endpoints that answer "not
 * yet" after a start (distance with data, and the #1659 warm-up gate of rf,
 * topology and channels), so the Analytics page draws every tab at once.
 */

function notBuilding(body) {
  try { return JSON.parse(body).status !== 'building'; } catch (_) { return true; }
}

async function getReady(base, path, options = {}) {
  const ready = options.ready || notBuilding;
  const timeoutMs = options.timeoutMs || 60000;
  const intervalMs = options.intervalMs || 200;
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer';
  for (;;) {
    try {
      const r = await fetch(base + path, { signal: AbortSignal.timeout(Math.max(1000, Math.min(10000, deadline - Date.now()))) });
      const body = await r.text();
      last = r.status + ' ' + body.slice(0, 300);
      if (r.status === 200 && ready(body)) return body;
    } catch (e) {
      last = String(e && e.message || e);
    }
    if (Date.now() + intervalMs > deadline) throw new Error(`${path} never answered with data within ${timeoutMs} ms: ${last}`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

// The distance tab draws its sparkline from distOverTime.
function hasDistanceData(body) {
  try {
    const d = JSON.parse(body);
    return Array.isArray(d.distOverTime) && d.distOverTime.length > 0;
  } catch (_) { return false; }
}

// The default-shape requests the Analytics page makes; only those are gated.
const WARM_UP_ANALYTICS = ['/api/analytics/rf', '/api/analytics/topology', '/api/analytics/channels'];

async function waitForAnalytics(base, options = {}) {
  await Promise.all([
    getReady(base, '/api/analytics/distance', { ...options, ready: hasDistanceData }),
    ...WARM_UP_ANALYTICS.map(path => getReady(base, path, options)),
  ]);
}

module.exports = { getReady, notBuilding, hasDistanceData, waitForAnalytics, WARM_UP_ANALYTICS };
