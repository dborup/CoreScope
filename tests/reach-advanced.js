'use strict';
/* openReachAdvanced: folds out the Predicted reach panel's Advanced section
 * (#1833) in an E2E page, so a suite can use a field that lives there:
 * the receiver height, the model, the link budget sliders, the
 * environment loss and its Reset, and the budget line.
 *
 * Advanced is closed whenever the panel opens and closes again with the
 * panel, so a suite calls this after each open. It waits until the panel
 * is there, opens the section only if it is closed (a second call leaves
 * it open) and resolves once a field inside it has a box.
 *
 * opts.tap: open it with a real finger tap on the summary, as a phone
 * viewer would (true), or a mouse click (false); left out, a touch
 * context (navigator.maxTouchPoints) taps.
 */
async function openReachAdvanced(page, opts) {
  const o = opts || {};
  const summary = '[data-testid="reach-advanced-summary"]';
  await page.waitForSelector('[data-testid="reach-panel"]:not([hidden]) ' + summary, { timeout: 20000 });
  const open = await page.evaluate(() => document.querySelector('[data-testid="reach-advanced"]').open);
  if (!open) {
    await page.locator(summary).scrollIntoViewIfNeeded();
    const tap = o.tap !== undefined ? o.tap : await page.evaluate(() => navigator.maxTouchPoints > 0);
    if (tap) await page.locator(summary).tap();
    else await page.locator(summary).click();
  }
  await page.waitForFunction(() => {
    const d = document.querySelector('[data-testid="reach-advanced"]');
    const f = document.querySelector('[data-testid="reach-power"]');
    return d && d.open && f && f.checkVisibility() && f.getBoundingClientRect().height > 0;
  }, null, { timeout: 10000 });
}

module.exports = { openReachAdvanced };
