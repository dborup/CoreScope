'use strict';
// Unit test of tests/e2e-within.js (#2017): the bound a state wait keeps.
const assert = require('node:assert/strict');
const { within } = require('./tests/e2e-within');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  // A state that is already there returns at once, far inside the budget.
  let t = Date.now();
  assert.equal(await within(1000, async () => {}), true);
  assert.ok(Date.now() - t < 200, 'returned early');

  // A wait is handed the time that is left, and the waits share one budget.
  const seen = [];
  assert.equal(await within(1000, async (left) => { seen.push(left); await sleep(300); }, async (left) => { seen.push(left); }), true);
  assert.ok(seen[0] <= 1000 && seen[0] > 900, 'first wait gets the whole budget: ' + seen[0]);
  assert.ok(seen[1] < 750 && seen[1] > 600, 'second wait gets what is left: ' + seen[1]);

  // A state that comes later than the budget is not waited for: this is the
  // late product that the assertion after the wait must see as missing.
  t = Date.now();
  let late = false;
  const ok = await within(200, (left) => new Promise((res, rej) => {
    setTimeout(() => { late = true; res(); }, 1500).unref();
    setTimeout(() => rej(new Error('timeout')), left);
  }));
  assert.equal(ok, false);
  assert.equal(late, false, 'the late state had not come when within gave up');
  assert.ok(Date.now() - t < 600, 'gave up near the budget, not at 1.5 s: ' + (Date.now() - t));

  // A throwing wait does not throw out of within, and a spent budget skips the rest.
  assert.equal(await within(500, async () => { throw new Error('x'); }), false);
  let ran = false;
  assert.equal(await within(50, async () => { await sleep(80); }, async () => { ran = true; }), false);
  assert.equal(ran, false, 'a spent budget skips the next wait');

  console.log('test-within-bound: ok');
})().catch((e) => { console.error(e); process.exit(1); });
