#!/usr/bin/env node
/*
 * scripts/check-assert-playwright-handle.js — issue #1727
 *
 * Flags an `assert.*equal` call (equal, strictEqual, deepEqual, their
 * `not` forms, `assert.strict.*`) that compares a Playwright object: an
 * element handle (`page.$`, `page.$$`, `waitForSelector`), a locator
 * (`locator`, `getBy*`, chained `first`/`nth`/`filter`…), a response or
 * request (`goto`, `waitForResponse`…), a page/context/browser or a
 * JSHandle — either directly as an argument or through a variable that
 * was assigned one earlier in the same block.
 *
 * Why: when such an assertion fails, Node describes the compared values
 * for the AssertionError. For a Playwright object that walks its
 * connection and everything behind it: the test process grows by
 * hundreds of MB a second until the system kills it (63 GB in #1727, a
 * custom message does not help), so a real fault shows as a lost runner
 * instead of a red test. Compare a count or a boolean instead.
 *
 * Matching is a heuristic, not a JS parser: comments, strings, template
 * literals and regex literals are blanked first (offsets kept), then
 * assert calls are split into top-level arguments. A variable counts up
 * to the end of the block of its declaration (`let h; for (…) { h = … }`
 * then `assert.equal(h, …)` is found); a later plain assignment of the
 * name before the assert cancels it. Not followed: a handle through a
 * ternary, `||`, destructuring or an array element, a shadowing
 * parameter of the same name, templates nested inside templates.
 *
 * Exit code: 0 = clean, 1 = violations (file:line and what to write),
 * 2 = usage/environment error.
 *
 * Usage:
 *   node scripts/check-assert-playwright-handle.js          # lints the repo
 *   node scripts/check-assert-playwright-handle.js --dir x  # lints another directory
 */
'use strict';
const fs = require('fs');
const path = require('path');

let dir = path.join(__dirname, '..');
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--dir' && process.argv[i + 1]) dir = process.argv[++i];
}
if (!fs.existsSync(dir)) {
  console.error('check-assert-playwright-handle: directory not found: ' + dir);
  process.exit(2);
}

const SKIP_DIRS = new Set(['node_modules', 'vendor', '.git', 'firmware']);
// Its own self-test holds deliberately bad examples as source strings.
const SKIP_FILES = new Set(['test-check-assert-playwright-handle.js']);
const EXTS = new Set(['.js', '.mjs', '.cjs']);

function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('_wt-') || ent.name.startsWith('.')) continue;
        stack.push(full);
      } else if (ent.isFile() && EXTS.has(path.extname(ent.name)) && !SKIP_FILES.has(ent.name)) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

// ---- blanking -------------------------------------------------------------

const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'yield', 'await', 'delete', 'instanceof', 'new']);

// Returns src with the contents of comments, strings, templates and regex
// literals replaced by spaces (newlines kept), so offsets and lines match.
function blank(src) {
  const out = src.split('');
  const n = src.length;
  const wipe = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  let lastSig = -1; // index of the last significant (non-space) char kept
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      let j = src.indexOf('\n', i);
      if (j === -1) j = n;
      wipe(i, j); i = j; continue;
    }
    if (c === '/' && d === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j === -1 ? n : j + 2;
      wipe(i, j); i = j; continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (c !== '`' && src[j] === '\n') break;
        j++;
      }
      wipe(i + 1, Math.min(j, n)); lastSig = Math.min(j, n - 1); i = j + 1; continue;
    }
    if (c === '/' && isRegexStart(out, lastSig)) {
      let j = i + 1, inClass = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) break;
        j++;
      }
      wipe(i + 1, Math.min(j, n)); lastSig = Math.min(j, n - 1); i = j + 1; continue;
    }
    if (!/\s/.test(c)) lastSig = i;
    i++;
  }
  return out.join('');
}

function isRegexStart(out, lastSig) {
  if (lastSig < 0) return true;
  const p = out[lastSig];
  if (REGEX_AFTER_CHAR.has(p)) return true;
  if (/[\w$]/.test(p)) {
    let k = lastSig;
    while (k >= 0 && /[\w$]/.test(out[k])) k--;
    return REGEX_AFTER_WORD.has(out.slice(k + 1, lastSig + 1).join(''));
  }
  return false;
}

// ---- small parsing helpers (on blanked source) ----------------------------

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = new Set([')', ']', '}']);

function matchClose(s, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (OPEN[s[i]]) depth++;
    else if (CLOSE.has(s[i]) && --depth === 0) return i;
  }
  return -1;
}

function matchOpen(s, closeIdx) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    if (CLOSE.has(s[i])) depth++;
    else if (OPEN[s[i]] && --depth === 0) return i;
  }
  return -1;
}

function splitArgs(s) {
  const args = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (OPEN[s[i]]) depth++;
    else if (CLOSE.has(s[i])) depth--;
    else if (s[i] === ',' && depth === 0) { args.push(s.slice(start, i)); start = i + 1; }
  }
  args.push(s.slice(start));
  return args;
}

// End offset of the innermost `{ … }` block that contains position p.
function blockEnd(s, p) {
  let depth = 0;
  for (let i = p; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth < 0) return i;
  }
  return s.length;
}

// Right-hand side of an assignment starting at `from`: up to a top-level
// `;`, `,`, closing bracket or line end (unless the next line continues a
// chain with `.` / `?.`).
function rhsEnd(s, from) {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (OPEN[c]) depth++;
    else if (CLOSE.has(c)) { if (depth === 0) return i; depth--; }
    else if (depth === 0 && (c === ';' || c === ',')) return i;
    else if (depth === 0 && c === '\n' && s.slice(from, i).trim()) {
      const rest = s.slice(i).match(/^\s*(\S)/);
      if (!rest || rest[1] !== '.' && rest[1] !== '?') return i;
    }
  }
  return s.length;
}

// ---- classification -------------------------------------------------------

const KIND_OF = Object.create(null);
for (const m of ['$', '$$', 'waitForSelector', 'elementHandle', 'elementHandles']) KIND_OF[m] = 'element';
for (const m of ['locator', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'getByTestId', 'frameLocator']) KIND_OF[m] = 'locator';
for (const m of ['goto', 'reload', 'goBack', 'goForward', 'waitForResponse', 'waitForRequest', 'waitForNavigation']) KIND_OF[m] = 'response';
for (const m of ['newPage', 'newContext', 'launch', 'waitForEvent', 'contentFrame', 'ownerFrame']) KIND_OF[m] = 'page';
for (const m of ['evaluateHandle', 'waitForFunction']) KIND_OF[m] = 'jshandle';
const LOCATOR_CHAIN = new Set(['first', 'last', 'nth', 'filter', 'and', 'or']);

const FIX = {
  element: 'compare a count or a boolean: assert.equal(await page.locator(SELECTOR).count(), 0)',
  locator: 'compare a value read from it: await loc.count(), await loc.isVisible(), await loc.textContent()',
  response: 'compare a field of it, e.g. res.status() or res.url(), or a boolean such as res !== null',
  page: 'compare a value read from it, or a boolean, never the object itself',
  jshandle: 'compare await handle.jsonValue() or a boolean, never the handle itself',
};
const WHAT = {
  element: 'an element handle', locator: 'a locator', response: 'a response/request',
  page: 'a page/context/browser object', jshandle: 'a JSHandle',
};

function classify(expr, lookupVar) {
  let e = expr.trim();
  for (;;) {
    const before = e;
    e = e.replace(/^await\s+/, '').trim();
    if (e[0] === '(' && matchClose(e, 0) === e.length - 1) e = e.slice(1, -1).trim();
    if (e === before) break;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return lookupVar(e);
  if (!e.endsWith(')')) return null;
  const open = matchOpen(e, e.length - 1);
  if (open <= 0) return null;
  const m = e.slice(0, open).match(/\??\.\s*([A-Za-z_$][\w$]*)\s*$/);
  if (!m) return null;
  const receiver = e.slice(0, open - m[0].length);
  if (!receiver.trim()) return null;
  if (KIND_OF[m[1]]) return KIND_OF[m[1]];
  if (LOCATOR_CHAIN.has(m[1])) return classify(receiver, lookupVar) === 'locator' ? 'locator' : null;
  // `.catch(() => null)` / `.finally(…)` keep what the promise resolves to.
  if (m[1] === 'catch' || m[1] === 'finally') return classify(receiver, lookupVar);
  return null;
}

// ---- scanning -------------------------------------------------------------

const ASSERT_NAMES = new Set(['equal', 'notEqual', 'strictEqual', 'notStrictEqual', 'deepEqual', 'notDeepEqual', 'deepStrictEqual', 'notDeepStrictEqual', 'partialDeepStrictEqual']);
const ASSERT_RE = /(?<![\w$.])assert\s*(?:\.\s*strict\s*)?\.\s*([A-Za-z]+)\s*\(/g;
const ASSIGN_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;
const DECL_RE = /\b(?:let|var|const)\s+([A-Za-z_$][\w$]*)/g;

function scanSource(src) {
  const s = blank(src);
  // Declarations, for the scope of a later plain assignment (`let h; … { h = … }`).
  const decls = new Map(); // name -> [offset]
  DECL_RE.lastIndex = 0;
  let d;
  while ((d = DECL_RE.exec(s)) !== null) {
    if (!decls.has(d[1])) decls.set(d[1], []);
    decls.get(d[1]).push(d.index);
  }
  // A handle lives to the end of the block of its declaration; for a plain
  // assignment that is the latest declaration of the name still in scope,
  // else the assignment's own block.
  const scopeEnd = (name, at) => {
    const own = blockEnd(s, at);
    if (/\b(?:let|var|const)\s+$/.test(s.slice(Math.max(0, at - 12), at))) return own;
    const list = decls.get(name) || [];
    for (let k = list.length - 1; k >= 0; k--) {
      if (list[k] >= at) continue;
      const end = blockEnd(s, list[k]);
      if (end >= at) return end;
    }
    return own;
  };
  // Assignments: every one per name (handle or not), in source order.
  const assigns = new Map(); // name -> [{ at, kind, end }]
  const noVars = () => null;
  ASSIGN_RE.lastIndex = 0;
  let m;
  while ((m = ASSIGN_RE.exec(s)) !== null) {
    const from = m.index + m[0].length;
    const kind = classify(s.slice(from, rhsEnd(s, from)), noVars);
    if (!assigns.has(m[1])) assigns.set(m[1], []);
    assigns.get(m[1]).push({ at: m.index, kind, end: kind ? scopeEnd(m[1], m.index) : -1 });
  }
  const lookupAt = p => name => {
    const list = assigns.get(name);
    if (!list) return null;
    let last = null;
    for (const a of list) if (a.at < p) last = a; else break;
    // The latest assignment before p decides; a handle counts only inside its block.
    return last && last.kind && p <= last.end ? last.kind : null;
  };

  const found = [];
  ASSERT_RE.lastIndex = 0;
  while ((m = ASSERT_RE.exec(s)) !== null) {
    if (!ASSERT_NAMES.has(m[1])) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(s, open);
    if (close === -1) continue;
    const args = splitArgs(s.slice(open + 1, close)).slice(0, 2);
    const lookup = lookupAt(m.index);
    for (const a of args) {
      const kind = classify(a, lookup);
      if (kind) {
        found.push({ line: s.slice(0, m.index).split('\n').length, call: 'assert.' + m[1], kind });
        break;
      }
    }
  }
  return found;
}

const violations = [];
let files = 0;
for (const f of walk(dir)) {
  files++;
  for (const v of scanSource(fs.readFileSync(f, 'utf8'))) violations.push({ file: path.relative(dir, f), ...v });
}

if (violations.length) {
  console.error('check-assert-playwright-handle: ' + violations.length + ' assertion(s) compare a Playwright object (#1727).');
  console.error('When one fails, Node describes the whole object and the test process can use all memory instead of failing.');
  for (const v of violations) {
    console.error('  ' + v.file + ':' + v.line + ': ' + v.call + ' compares ' + WHAT[v.kind] + ' — ' + FIX[v.kind]);
  }
  process.exit(1);
}
console.log('check-assert-playwright-handle: OK — ' + files + ' file(s), no assertion compares a Playwright object.');
