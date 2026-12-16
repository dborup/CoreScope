'use strict';
/* openFromNav: click a page's link in the desktop top nav, the way a user
 * does (#1038 M2; review PR#1351 N1).
 *
 * The link is inline in the nav strip, or in its More menu when the
 * Priority+ layout has moved it there. That layout runs again as the nav
 * fills in (fonts, the stats on the right), so a link can move between the
 * strip and More under a click; such a click fails and is retried.
 *
 * A click that landed is never repeated. The click sets the hash at once,
 * but the page it opens can keep a loaded machine's main thread busy for
 * seconds (Analytics' first render: about 2.4 s of long tasks at 4x CPU
 * throttling), so the wait for the hash can time out after the page has
 * already moved. The old loop then clicked the now-active link again with
 * the same short budget, on the same busy page, until all ten attempts had
 * failed: "could not open Analytics from the nav" while the page was on
 * Analytics. Every attempt therefore reads the hash first, and is done when
 * the page is there.
 *
 * Guarded by test-nav-open-helper.js.
 */

const ATTEMPTS = 10;
const STEP_MS = 1500;

async function openFromNav(page, route) {
  const inline = '.nav-links a[data-route="' + route + '"]';
  const inMore = '#navMoreMenu a[href="#/' + route + '"]';
  const there = () => page.evaluate((r) => location.hash === '#/' + r || location.hash.startsWith('#/' + r + '?'), route).catch(() => false);
  await page.waitForSelector('#navMoreBtn', { timeout: 15000 });
  for (let i = 0; i < ATTEMPTS; i++) {
    if (await there()) return;
    try {
      if (await page.isVisible(inline)) await page.click(inline, { timeout: STEP_MS });
      else { await page.click('#navMoreBtn', { timeout: STEP_MS }); await page.click(inMore, { timeout: STEP_MS }); }
      await page.waitForFunction((r) => location.hash === '#/' + r || location.hash.startsWith('#/' + r + '?'), route, { timeout: STEP_MS });
      return;
    } catch (_) { await page.keyboard.press('Escape').catch(() => {}); }
  }
  if (await there()) return;
  throw new Error('could not open ' + route + ' from the nav');
}

module.exports = { openFromNav, ATTEMPTS, STEP_MS };
