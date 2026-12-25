'use strict';
// #1663: scripts/ci/e2e-sleep-audit.js finds the "short fixed sleep, then it
// must have happened by now" pattern. A suite with it, or on its list of
// suites found by reading, is not parallelSafe.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { sleepThenAssert, auditFiles, READ_TIMING } = require('./scripts/ci/e2e-sleep-audit');

const flagged = source => sleepThenAssert(source).length > 0;

test('a fixed wait followed by an assertion that something happened is flagged', () => {
  for (const source of [
    "await page.waitForTimeout(600);\nconst v = await page.evaluate(() => localStorage.x);\nassert.equal(v, '1');",
    "await sleep(300);\nassert(count === 1, 'one request');",
    "await delay(500);\nassert.ok(st.open);",
    "await new Promise(r => setTimeout(r, 200));\nexpect(await el.textContent()).toBe('Copied');",
    "await page.waitForTimeout(250);\ns = await focusInfo(page);\nassert(s.where === 'box' && s.listOpen, 'open');",
    "await page.waitForTimeout(250);\nassert(st.credit !== null, 'no attribution');",
    "await page.waitForTimeout(300);\ncheck(await b1.evaluate(el => el.open), 'opens');",
    "await page.waitForTimeout(300);\nassertOrdered(rows);",
    "await page.waitForTimeout(300);\nassert(rec.n === before + 1, 'exactly one more request');",
  ]) assert.ok(flagged(source), source);
});

test('an assertion that nothing happened or nothing changed is what a fixed wait is for', () => {
  for (const source of [
    "await page.waitForTimeout(800);\nassert.equal(requests.length, 0);",
    "await page.waitForTimeout(800);\nassert.ok(!shown, 'no banner');",
    "await page.waitForTimeout(800);\nassert(!(await visible(page)), 'stays hidden');",
    "await page.waitForTimeout(800);\nassert.notEqual(a, b);",
    "await page.waitForTimeout(800);\nassert(count === 0, 'no request');",
    "await page.waitForTimeout(800);\nassert.equal(location.hash, before, 'plain text navigated');",
    "await page.waitForTimeout(800);\nassert(JSON.stringify(now) === JSON.stringify(start.labels));",
    "await page.waitForTimeout(800);\nassert(el, 'the list must not close');",
    "await page.waitForTimeout(800);\nawait expect(rows).not.toBeVisible();",
  ]) assert.ok(!flagged(source), source);
});

test('a polling wait before the assertion, or a wait inside a loop, is not a fixed wait', () => {
  for (const source of [
    "await page.waitForTimeout(300);\nawait page.waitForSelector('.row');\nassert.ok(true);",
    "await page.waitForTimeout(300);\nawait page.waitForFunction(() => window.x);\nassert.equal(x, 1);",
    "for (let i = 0; i < 50 && !done; i++) await page.waitForTimeout(100);\nassert.ok(done);",
    "while (Date.now() < until) {\n  if (await ready()) break;\n  await sleep(50);\n}\nassert.ok(await ready());",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nassert.ok(true);",
  ]) assert.ok(!flagged(source), source);
});

test('a named function that ends in a fixed wait counts as a wait where it is called', () => {
  const helper = "async function setNum(page, v) {\n  await page.fill('#n', v);\n  await page.waitForTimeout(600);\n}\n";
  const hits = sleepThenAssert(helper + "await setNum(page, 3);\nassert.equal(await stored(), 3);");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 3);
  assert.match(hits[0].wait, /in setNum, called at line 5/);
  assert.ok(!flagged(helper + "await setNum(page, 3);\nawait page.waitForFunction(() => window.saved);\nassert.equal(await stored(), 3);"));
  const arrow = "const swipe = async (page) => {\n  await page.mouse.up();\n  await page.waitForTimeout(800);\n};\nawait swipe(page);\nassert.equal(requests, 1);";
  assert.ok(flagged(arrow));
});

test('the end of an anonymous callback is read past, to the assertion of its caller', () => {
  const source = "const r = await page.evaluate(async () => {\n  btn.click();\n  await new Promise(r => setTimeout(r, 200));\n  return { text: btn.textContent };\n});\nassert(r.text.indexOf('Copied') >= 0);";
  assert.ok(flagged(source));
});

test('the window is 15 code lines after the wait', () => {
  const filler = n => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
  assert.ok(flagged(`await page.waitForTimeout(300);\n${filler(14)}\nassert.ok(x);`));
  assert.ok(!flagged(`await page.waitForTimeout(300);\n${filler(15)}\nassert.ok(x);`));
});

test('no parallelSafe suite has the pattern or is on the list of suites found by reading', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'scripts/e2e-shards.json'), 'utf8'));
  const found = auditFiles(__dirname, manifest.parallelSafe);
  assert.deepEqual([...found.keys()], [], 'move these suites out of parallelSafe: ' + [...found].map(([file, hits]) => `${file}:${hits[0].line}`).join(', '));
  const listed = new Set(manifest.parallelSafe);
  for (const file of Object.keys(READ_TIMING)) {
    assert.ok(fs.existsSync(path.join(__dirname, file)), `${file} on READ_TIMING exists`);
    assert.ok(!listed.has(file), `${file} runs alone: ${READ_TIMING[file]}`);
  }
});

test('the suites the review of PR 1728 named run alone', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'scripts/e2e-shards.json'), 'utf8'));
  const listed = new Set(manifest.parallelSafe);
  for (const file of [
    'test-issue-1625-filter-tab-trap-e2e.js',
    'test-issue-839-map-polish-e2e.js',
    'test-issue-1232-live-my-packets-e2e.js',
    'test-issue-723-m4-heritage-customizer-e2e.js',
    'test-issue-941-m2-nodes-in-reach-e2e.js',
  ]) assert.ok(!listed.has(file), `${file} runs alone`);
});
