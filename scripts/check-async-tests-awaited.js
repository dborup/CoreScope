#!/usr/bin/env node
/* scripts/check-async-tests-awaited.js (#2015)
 *
 * Finds unit test files that give an `async` test to a runner that does not
 * wait for it. The shape it looks for:
 *
 *   function test(name, fn) { try { fn(); passed++; } catch (e) { failed++; } }
 *   test('x', async () => { await something(); assert.ok(false); });
 *
 * The runner calls fn(), gets a promise back, and counts the test as passed
 * at once; the failure after the first `await` is never seen. The fix is
 * scripts/awaited-test-runner.js, or any runner that awaits / .then()s the
 * value that fn() returns.
 *
 * A file is reported when BOTH hold:
 *   1. it defines a runner, `function NAME(..., fn) { ... }`, or the same as
 *      `const NAME = function (..., fn) {` or `const NAME = (..., fn) => {`,
 *      whose body never uses `await`, `.then` or `Promise`;
 *   2. it calls NAME(title, async ...) with an async callback written there.
 * Not seen: a callback passed by name, and a runner without braces.
 * A file with only sync tests, a file that uses a runner from a module
 * (node:test, scripts/awaited-test-runner.js) and a runner that handles the
 * returned promise are all left alone.
 *
 * Usage: node scripts/check-async-tests-awaited.js [file ...]
 *   no file: every test-*.js file listed with `run` in test-all.sh.
 * Exit 1 if a file is reported.
 */
'use strict';

const fs = require('fs');
const path = require('path');

// Text with comments, string contents and regular expressions blanked, so
// braces and quotes inside them do not confuse the scan. Offsets stay the same.
function blank(src) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i++; } out += '\n'; continue; }
    if (c === '/' && n === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i++; continue;
    }
    // a slash that cannot be a division starts a regular expression
    if (c === '/' && /(?:^|[(,=:[!&|?{};\n]|\breturn)$/.test(out.replace(/[ \t]+$/, '').slice(-7))) {
      const re = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//.exec(src.slice(i, i + 2000));
      if (re) { out += ' '.repeat(re[0].length); i += re[0].length - 1; continue; }
    }
    if (c === '"' || c === "'" || c === '`') {
      out += c; i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        out += src[i] === '\n' ? '\n' : ' '; i++;
      }
      out += c; continue;
    }
    out += c;
  }
  return out;
}

// Body of the function whose `{` is at `open` in the blanked text.
function bodyAt(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

// Reports { runner, line } for each runner that does not wait and is given an
// async callback. src is the real source, text the blanked one.
function findProblems(src) {
  const text = blank(src);
  const problems = [];
  const def = /\b(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\b\s*)?(?:function\b\s*[\w$]*)?)\s*\(([^)]*)\)\s*(?:=>\s*)?\{/g;
  let m;
  while ((m = def.exec(text))) {
    const name = m[1] || m[2];
    const params = m[3].split(',').map((s) => s.trim()).filter(Boolean);
    if (params.length < 2) continue;                    // a runner takes (name, fn)
    const body = bodyAt(text, m.index + m[0].length - 1);
    const fnParam = params[1].replace(/=.*$/, '').trim();
    if (!new RegExp('\\b' + fnParam.replace(/\$/g, '\\$') + '\\s*\\(').test(body)) continue; // never calls fn
    if (/\bawait\b|\.then\b|\bPromise\b/.test(body)) continue; // handles the promise
    // calls: NAME(title, async ...); the blanked text has no calls in
    // comments or strings, and its title literals are all spaces
    const call = new RegExp('(^|[^\\w$.])' + name.replace(/\$/g, '\\$') +
      "\\(\\s*(?:'[^'\\n]*'|\"[^\"\\n]*\"|`[^`]*`|[^,()'\"`]+)\\s*,\\s*async\\b", 'g');
    const c = call.exec(text);
    if (c) {
      problems.push({ runner: name, line: text.slice(0, c.index + c[1].length).split('\n').length });
    }
  }
  return problems;
}

function listedFiles(root) {
  const sh = fs.readFileSync(path.join(root, 'test-all.sh'), 'utf8');
  const files = [];
  for (const line of sh.split('\n')) {
    const m = /^\s*run\s+(test-[\w.-]+\.js)\s*$/.exec(line);
    if (m) files.push(m[1]);
  }
  return files;
}

function main(argv) {
  const root = path.resolve(__dirname, '..');
  const files = argv.length ? argv : listedFiles(root).map((f) => path.join(root, f));
  let bad = 0;
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    for (const p of findProblems(fs.readFileSync(f, 'utf8'))) {
      bad++;
      console.error(`❌ ${path.relative(process.cwd(), f)}:${p.line}: async test given to ${p.runner}(), ` +
        'which does not wait for the promise it returns; a failure after the first await is counted as passed. ' +
        "Use require('./scripts/awaited-test-runner') or make the runner await the result (#2015).");
    }
  }
  if (!bad) console.log(`async-test check: ${files.length} files, none gives an async test to a runner that does not wait`);
  return bad ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { findProblems };
