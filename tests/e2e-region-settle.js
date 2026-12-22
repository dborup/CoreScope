'use strict';

const { performance } = require('node:perf_hooks');

// Match the existing #531 request counts exactly, including requests that
// eventually abort. Only a terminal event (not response headers) ends an
// in-flight request. Leave the ledger intact across navigation/reload so
// callers can take marks at the same boundaries as before.
function trackApiRequests(page, now = () => performance.now()) {
  const state = { urls: [], pending: new Set(), lastActivity: now(), now };
  page.on('request', request => {
    if (!request.url().includes('/api/')) return;
    state.urls.push(request.url());
    state.pending.add(request);
    state.lastActivity = now();
  });
  const ended = request => {
    if (state.pending.delete(request)) state.lastActivity = now();
  };
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);
  return state;
}

// The 1s quiet interval is the existing #556 late-request observation
// window: requests triggered by a completed response, or by the 300ms
// theme-refresh debounce, must fall in the same phase's request count.
// This is an observation of the current lifecycle, not proof that arbitrary
// future timers can never issue a request. Count/absence assertions may also
// require a minimum observation window, independently of network quiet.
async function apiIdle(page, { observeMs = 0, timeoutMs = 20000 } = {}) {
  const { __api: state } = page;
  const start = state.now();
  const deadline = start + timeoutMs;
  while (true) {
    const now = state.now();
    if (now >= deadline) {
      throw new Error(`API readiness timed out after ${timeoutMs}ms (${state.pending.size} pending, ${state.urls.length} requests)`);
    }
    if (state.pending.size === 0 && now - Math.max(start, state.lastActivity) >= 1000 && now - start >= observeMs) return;
    await page.waitForTimeout(Math.min(50, deadline - now));
  }
}

module.exports = { trackApiRequests, apiIdle };
