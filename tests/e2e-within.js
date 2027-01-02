'use strict';

// #2017 (PR#2039 review F1/F2): a browser suite's fixed wait of W ms is also a
// promise about the product: the state shows within W ms, and the assertion
// that follows reads it then. A wait for the state with a limit of 15 s would
// pass a product that is seconds late. within(W, ...) keeps that bound and
// still saves the rest of the time: it returns as soon as every wait has
// passed, and when the budget runs out (or a wait throws) it gives up quietly,
// so the assertion that follows reads the state and reports the failure in
// words, as it did after the fixed wait. The limit is never larger than the
// fixed wait it replaces.
//
// Each wait is a function that gets the milliseconds left and returns a
// promise, e.g. left => page.waitForFunction(fn, arg, { timeout: left }).
// The result is true when every wait passed within the budget.
async function within(ms, ...waits) {
  const end = Date.now() + ms;
  for (const wait of waits) {
    const left = end - Date.now();
    if (left <= 0) return false;
    try { await wait(left); } catch (_) { return false; }
  }
  return true;
}

module.exports = { within };
