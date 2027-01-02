'use strict';
/* Wait until every finite animation on the page has ended, but never longer
 * than `ms`: a paused or very long animation would otherwise hang the run
 * (#2118). Rejects with a message that names the animation. */
async function waitForAnimations(page, ms = 5000) {
  const stuck = await page.evaluate((limit) => {
    const pending = document.getAnimations()
      .filter((a) => a.effect && a.effect.getComputedTiming().endTime !== Infinity && a.playState !== 'finished');
    if (!pending.length) return null;
    return Promise.race([
      Promise.all(pending.map((a) => a.finished)).then(() => null),
      new Promise((resolve) => setTimeout(() => resolve(pending.filter((a) => a.playState !== 'finished')
        .map((a) => `${a.animationName || a.transitionProperty || 'animation'} (${a.playState})`).join(', ')), limit)),
    ]);
  }, ms);
  if (stuck) throw new Error(`animations still running after ${ms} ms: ${stuck}`);
}
module.exports = { waitForAnimations };
