'use strict';
/* What moves the node page under a tap, for the E2E suites that tap on it
 * (test-node-telemetry-e2e.js, test-node-remote-e2e.js): its own re-render
 * after it loads (settled) and its ?section= arrival hold (readerScrolls).
 *
 * The re-render: app.js debounces the boot's theme-changed into one
 * theme-refresh about 300 ms on, and the node page answers it with
 * loadFullNode, which moves every section into a new page (adopt). A tap
 * while that happens gives no click: seen at 375x560, a tap ~200 ms in, the
 * refresh at ~410 ms, the control the same and in the page, nothing sent.
 * So a tap waits until the customizer's init is done, the refresh came
 * after the last theme change, and nothing was re-rendered for 300 ms since
 * (the pattern of test-issue-1033-phone-polish-e2e.js waitHomeReady).
 */

// recordReRenders: each theme-changed and theme-refresh, and each time the
// node page put its sections into a new page (a new #node-remote), on
// window.__ntChanged, __ntRefreshes and __ntSections (performance.now()).
async function recordReRenders(ctx) {
  await ctx.addInitScript(() => {
    window.__ntRefreshes = []; window.__ntChanged = 0; window.__ntSections = [];
    window.addEventListener('theme-changed', () => { window.__ntChanged = performance.now(); });
    window.addEventListener('theme-refresh', () => { window.__ntRefreshes.push(performance.now()); });
    let last = null;
    new MutationObserver(() => {
      const sec = document.getElementById('node-remote');
      if (sec && sec !== last) { last = sec; window.__ntSections.push(performance.now()); }
    }).observe(document, { childList: true, subtree: true });
  });
}

// settled: the page has done its own re-render after loading.
async function settled(page) {
  await page.waitForFunction(() => {
    const r = window.__ntRefreshes, sec = window.__ntSections;
    if (!(window._customizerV2 && window._customizerV2.initDone) || !r.length) return false;
    const refreshed = r[r.length - 1];
    const moved = Math.max(refreshed, sec.length ? sec[sec.length - 1] : 0);
    return window.__ntChanged <= refreshed && performance.now() - moved >= 300;
  }, null, { timeout: 15000, polling: 50 });
}

// readerScrolls: the input a reader's own scroll sends, before a suite
// scrolls a control into view by script and taps it.
//
// A node page opened with ?section= holds that section for 10 s after it
// arrives: every 250 ms it puts the section back at the top, until the
// reader touches, clicks, scrolls with a wheel or types
// (deep-link-scroll.js). A reader scrolls to a control before tapping it,
// and that scroll ends the hold. tapWhenSettled and the suites' own
// measures scroll by script, which sends no input, so the hold went on: it
// moved the page between the last read and the touch, and the tap missed
// (CI at 375x560: Turn on, nothing sent, the section back at the top).
// The wheel is the one input of the hold's that nothing else on the node
// page tracks (a pointer or touch starts the page's own press and gesture
// tracking). Being synthetic, it scrolls nothing; with no hold it changes
// nothing.
async function readerScrolls(page) {
  await page.dispatchEvent('body', 'wheel');
}

module.exports = { recordReRenders, settled, readerScrolls };
