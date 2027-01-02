'use strict';
/* waitThemeSettled: wait until the page has taken the server's theme
 * settings and has sent every theme-refresh that comes of them (#2044).
 *
 * A cold load runs the customizer pipeline for the boot theme and, once
 * /api/config/theme has answered, for the server's settings; each run that
 * changes something drawn sends theme-changed, and app.js turns that into one
 * theme-refresh 300 ms later (public/app.js, themeRefreshPending). A suite that
 * waits for "a theme refresh" and then taps can meet the second one: on a slow
 * server it comes a second or more later. Waiting for the *last* one is:
 * customizer init done (the server's settings are applied) and no
 * theme-refresh still on its timer.
 *
 * Where the page has no customizer (it did not load) the wait is over at once.
 * No fixed wait: both conditions are the page's own state.
 */
async function waitThemeSettled(page, opts) {
  const timeout = (opts && opts.timeout) || 15000;
  await page.waitForFunction(() => {
    const c = window._customizerV2;
    if (!c) return true;
    if (!c.initDone) return false;
    return typeof window.themeRefreshPending === 'function' ? !window.themeRefreshPending() : true;
  }, null, { timeout });
}

module.exports = { waitThemeSettled };
