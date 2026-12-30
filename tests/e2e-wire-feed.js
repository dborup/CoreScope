'use strict';

// #1937: the height of the MeshView Wire feed once its layout has settled. In the
// frame that draws the first lines, Chromium gives .wire-scroll its flex
// basis (16rem, 224 px) and lets it grow to the free space one frame later
// (the :has(.wire-line) rules in public/wire.css); a suite that measures the
// moment the lines are there can read that one frame. This waits until three
// reads 50 ms apart agree and returns the height; the caller asserts on it.
// A feed that stays low keeps its low height, so the assert still fails.
async function settledFeedHeight(page) {
  const read = () => page.locator('.wire-scroll').evaluate(el => el.clientHeight);
  let last = await read();
  for (let same = 0, i = 0; same < 2; i++) {
    if (i === 100) throw new Error('the height of the Wire feed never settles, last read ' + last + ' px');
    await page.waitForTimeout(50);
    const now = await read();
    same = now === last ? same + 1 : 0;
    last = now;
  }
  return last;
}

module.exports = { settledFeedHeight };
