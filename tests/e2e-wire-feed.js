'use strict';

// A value of the MeshView Wire page once its layout has settled: three reads
// 50 ms apart agree. A value that stays wrong keeps its wrong value, so the
// caller's assert still fails.
async function settled(read, what) {
  let last = await read();
  for (let same = 0, i = 0; same < 2; i++) {
    if (i === 100) throw new Error(what + ' never settles, last read ' + last);
    await new Promise(resolve => setTimeout(resolve, 50));
    const now = await read();
    same = now === last ? same + 1 : 0;
    last = now;
  }
  return last;
}

// #1937: the height of the feed once its layout has settled. A suite that
// measures the moment the lines are there could read one frame of the
// feed's flex basis (16rem, 224 px) before #1939.
function settledFeedHeight(page) {
  return settled(() => page.locator('.wire-scroll').evaluate(el => el.clientHeight), 'the height of the Wire feed');
}

// #1939: the feed's height in each of the first frames that draw lines
// (after the page opens, and again after a failed load). An init script:
// it keeps at most 12 frames per time the lines come, and reads no layout
// while the feed is empty or after those frames.
function recordFeedFrames() {
  window.__wireFeedFrames = [];
  let run = null;
  (function frame() {
    const feed = document.querySelector('.wire-scroll');
    const lines = !!(feed && feed.querySelector('.wire-line'));
    if (!lines) run = null;
    else if (!run) window.__wireFeedFrames.push(run = []);
    if (run && run.length < 12) run.push(feed.clientHeight);
    requestAnimationFrame(frame);
  })();
}

// The frames of the last time the lines came, once 12 are recorded.
async function feedFrames(page) {
  await page.waitForFunction(() => (window.__wireFeedFrames.at(-1) || []).length === 12);
  return page.evaluate(() => window.__wireFeedFrames.at(-1));
}

module.exports = { settled, settledFeedHeight, recordFeedFrames, feedFrames };
