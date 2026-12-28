#!/usr/bin/env node
// #1663: finds the "short fixed sleep, then it must have happened by now"
// pattern in E2E suites. Such a suite is not parallelSafe: a busy neighbour
// can eat the sleep's margin. A suite is flagged when a fixed wait
// (page.waitForTimeout(…), await sleep/delay/wait/pause(…), or an inline
// setTimeout promise), of any length, is followed within WINDOW code lines
// by an assertion that something did happen, with no polling wait
// (waitForSelector, waitForFunction, expect.poll, …) in between. An
// assertion that nothing happened (a count of 0, assert.ok(!…), not, …) is
// what a fixed wait is for and does not flag; nor does one that compares
// with a value taken before the wait (nothing changed). A function that ends
// in a fixed wait counts as a wait where it is called. A wait inside a loop
// is a poll and does not count. The rule errs towards flagging: when in
// doubt, a suite runs alone.
//
//   node scripts/ci/e2e-sleep-audit.js            # parallelSafe suites that match (exit 1 if any)
//   node scripts/ci/e2e-sleep-audit.js --all      # every suite in the manifest
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WINDOW = 15; // code lines after the wait
const WAIT = /\.waitForTimeout\s*\(|\bawait\s+(?:sleep|delay|wait|pause)\s*\(|new Promise\s*\(\s*\(?\s*\w+\s*\)?\s*=>\s*setTimeout\s*\(/;
const WAIT_DEFINITION = /\b(?:function\s+(?:sleep|delay|wait|pause)\b|(?:const|let|var)\s+(?:sleep|delay|wait|pause)\s*=)/;
const POLL = /\.waitFor(?!Timeout)\w*\s*\(|\bwaitFor(?!Timeout)\w*\s*\(|\bexpect\.poll\b|\.toPass\s*\(|\b(?:poll|until|waitUntil|eventually|retry)\w*\s*\(/;
// assert(…), assert.x(…), assertSomething(…), expect(…), and the suites' own
// check(…), ok(…) and fail(…) helpers.
const ASSERT = /\bassert(?:\.\w+|[A-Z]\w*)?\s*\(|\bexpect\s*\(|(?<![.\w])(?:check|ok|fail)\s*\(|\bthrow\s+new\s+\w*Error\b/;
// A value taken before the wait, used as such (not before + 1).
const BEFORE = String.raw`\b(?:before|start|initial|prev|previous|old|orig|original|baseline|earlier)\w*(?:\.\w+)*\b(?!\s*[(+\-*/])`;
const NEGATIVE = [
  /\bassert\.(?:notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|doesNotMatch|doesNotThrow|doesNotReject|rejects|throws)\s*\(/,
  /\bassert(?:\.ok)?\s*\(\s*!/,
  /\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(.*,\s*(?:0|false|null|undefined|''|""|\[\]|\{\})\s*[,)]/,
  /(?<![!=<>])===?\s*(?:0|false|null|undefined)\b(?!\s*[.\w])/,
  /\.not\./,
  // Compared with the value from before the wait: guards that nothing changed.
  new RegExp(`(?:===?|!==?)\\s*(?:JSON\\.stringify\\()?${BEFORE}|${BEFORE}\\s*(?:===?|!==?)|\\bassert\\.\\w*[Ee]qual\\s*\\(.*,\\s*(?:JSON\\.stringify\\()?${BEFORE}`),
  /\b(?:must not|should not|mustn't|shouldn't|unchanged)\b/,
  /\.(?:toHaveCount|toBe|toEqual)\s*\(\s*(?:0|false|null)\s*\)|\.toBe(?:Falsy|Null|Undefined|Hidden)\s*\(/,
];

// Suites with a timing margin the pattern above does not see, found by
// reading them (#1663, review of PR 1728). They run alone too.
const READ_TIMING = {
  'test-883-kiosk-soak-e2e.js': 'asserts a rate in wall-clock time (at least one remount per 3 min) and heap/DOM budgets sampled over time',
  'test-883-kiosk-reload-e2e.js': 'a 300 ms wait in newCommit for a routed /api/health reply, asserted about 50 lines later; its time also anchors the reload-time checks',
  'test-bottom-nav-1061-e2e.js': 'endGeometry1474 ends in a fixed wait and reportEnd1474 then asserts the layout',
  'test-1040-tv-mode-area-e2e.js': 'tapInPlace (tests/e2e-1055-live.js) ends in delay(550), then the value is asserted',
  'test-issue-1533-live-replay-partial-e2e.js': 'polls with timeout 1400 ms for a state that ends when a reply held for 1500 ms arrives',
  'test-issue-1390-node-theme-refresh-e2e.js': 'a 250 ms wait and CDP round trips must fit inside the 1000 ms the app holds a re-render for a press',
  'test-issue-531-region-url-e2e.js': 'apiIdle (tests/e2e-region-settle.js) waits for 1 s of network quiet, then exact request counts are compared; the #556 flake',
  'test-issue-614-version-notice-e2e.js': 'a 300 ms wait for the baseline health read, which the banner check later depends on',
  'test-issue-1045-message-hash-scope-e2e.js': 'settle waits 1200 ms against an 800 ms quiet timer for the last re-render, then checks the table fit',
  'test-issue-1730-touch-targets-e2e.js': 'a 500 ms settle wait before the row heights are measured sits in a two-pass loop, which the pattern reads as a poll',
  'test-badges-page-1834-e2e.js': 'a badge reply held for 1500 ms must still be pending when the search box is drawn ("no cards yet")',
};

const strip = line => line.replace(/\/\/.*$/, '').trim();

// The line that opened the block around `line` (the innermost unclosed {
// before it), with the text up to that brace; null at the top level.
function opener(lines, line) {
  let depth = 0;
  for (let index = line; index >= 0; index--) {
    const text = strip(lines[index]);
    const end = index === line ? 0 : text.length;
    for (let c = end - 1; c >= 0; c--) {
      if (text[c] === '}') depth++;
      else if (text[c] === '{' && depth-- === 0) return { index, head: text.slice(0, c + 1) };
    }
  }
  return null;
}

// The name a function is called by, from the text that opens its body.
function functionName(head) {
  const m = head.match(/\bfunction\s+(\w+)\s*\(/) || head.match(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:function\b|\(?[\w\s,{}=.]*\)?\s*=>)/) ||
    head.match(/^\s*(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{$/);
  return m && !/^(?:if|for|while|switch|catch|with)$/.test(m[1]) ? m[1] : null;
}
const isFunctionHead = head => /\bfunction\b|=>\s*\{$/.test(head) || functionName(head) !== null;
const isLoopHead = head => /^\s*(?:\}\s*)?(?:for|while|do)\b/.test(head);

// What follows a wait (or a call of a function that ends in one) at
// `index`: the first assertion within WINDOW code lines, or { end } when the
// wait is the last statement of a named function, or null. The end of an
// anonymous function (a page.evaluate callback, say) is read past: its
// caller goes on below it.
function scanAfter(lines, index) {
  let seen = 0;
  for (let next = index + 1; next < lines.length && seen < WINDOW; next++) {
    const after = strip(lines[next]);
    if (!after || after.startsWith('*') || after.startsWith('/*')) continue;
    seen++;
    if (/^\}/.test(after)) {
      const block = opener(lines, next);
      if (block && isFunctionHead(block.head) && functionName(block.head)) return { end: block };
    }
    if (POLL.test(after)) return null;
    if (ASSERT.test(after)) {
      if (!NEGATIVE.some(pattern => pattern.test(after))) return { assert: after };
      return null;
    }
  }
  return null;
}

// Returns [{ line, wait, assert }] (1-based line numbers) for one source.
function sleepThenAssert(source) {
  const lines = source.split('\n');
  const hits = [];
  const helpers = new Map(); // function name -> line of its closing wait
  for (let index = 0; index < lines.length; index++) {
    const text = strip(lines[index]);
    if (!WAIT.test(text) || WAIT_DEFINITION.test(text)) continue;
    // A wait inside a loop is a poll, not a fixed wait.
    if (/^(?:\}\s*)?(?:for|while|do)\b/.test(text)) continue;
    const block = opener(lines, index);
    if (block && isLoopHead(block.head)) continue;
    const found = scanAfter(lines, index);
    if (found?.assert) hits.push({ line: index + 1, wait: text, assert: found.assert });
    else if (found?.end) {
      const name = functionName(found.end.head);
      if (name && !helpers.has(name)) helpers.set(name, index);
    }
  }
  // A function that ends in a fixed wait: its callers assert after it.
  for (const [name, waitLine] of helpers) {
    const call = new RegExp(`\\bawait\\s+${name}\\s*\\(`);
    for (let index = 0; index < lines.length; index++) {
      const text = strip(lines[index]);
      if (!call.test(text)) continue;
      const found = scanAfter(lines, index);
      if (found?.assert) {
        hits.push({ line: waitLine + 1, wait: `${strip(lines[waitLine])} (in ${name}, called at line ${index + 1})`, assert: found.assert });
        break;
      }
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

function auditFiles(root, files) {
  const out = new Map();
  for (const file of files) {
    const hits = sleepThenAssert(fs.readFileSync(path.join(root, file), 'utf8'));
    if (hits.length) out.set(file, hits);
  }
  return out;
}

if (require.main === module) {
  const root = process.cwd();
  const manifest = JSON.parse(fs.readFileSync(process.env.E2E_MANIFEST || path.join(root, 'scripts/e2e-shards.json'), 'utf8'));
  const files = process.argv[2] === '--all' ? manifest.suites.map(suite => suite.file) : manifest.parallelSafe || [];
  const found = auditFiles(root, files);
  for (const [file, hits] of found) {
    for (const hit of hits) console.log(`${file}:${hit.line}: ${hit.wait}  ->  ${hit.assert}`);
  }
  const read = files.filter(file => READ_TIMING[file]);
  for (const file of read) console.log(`${file}: ${READ_TIMING[file]}`);
  console.log(`${found.size} of ${files.length} suites have a fixed wait followed by an assertion; ${read.length} more are on READ_TIMING`);
  if (process.argv[2] !== '--all' && (found.size || read.length)) process.exitCode = 1;
}

module.exports = { sleepThenAssert, auditFiles, READ_TIMING, WINDOW };
