#!/usr/bin/env node
// test-preflight-xss-gate.js — exercises scripts/check-xss-sinks.sh against
// the testdata/preflight-xss fixtures. Asserts the bad fixtures HARD-FAIL
// (exit 1) and the good fixtures pass (exit 0).
//
// This is the repo-side validation of the canonical pr-preflight gate
// documented at ~/.openclaw/skills/pr-preflight/scripts/check-xss-sinks.sh.
// The skill-side script enforces the gate at PR-creation time; this test
// guards against regressions in the local mirror at scripts/check-xss-sinks.sh.
//
// Each fixture line is a behavioral assertion:
//   bad-* MUST fail   — proves the gate catches the unescaped sink class.
//   good-* MUST pass  — proves the gate doesn't false-positive on escaped
//                        or test-covered sinks.
//
// Exit 1 on any assertion failure.

'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const SCRIPT = path.resolve(__dirname, 'scripts/check-xss-sinks.sh');
const FIXTURE_DIR = path.resolve(__dirname, 'testdata/preflight-xss');

if (!fs.existsSync(SCRIPT)) {
  console.error(`FAIL: ${SCRIPT} missing`);
  process.exit(1);
}
if (!fs.existsSync(FIXTURE_DIR)) {
  console.error(`FAIL: ${FIXTURE_DIR} missing`);
  process.exit(1);
}

// Each case may specify which test file(s) to expose via PREFLIGHT_TEST_FILES.
const cases = [
  // bad fixtures: gate MUST flag (exit 1)
  { file: 'bad-1-template-literal.js', expect: 1, label: 'innerHTML template literal with ${name}' },
  { file: 'bad-2-setAttribute-href.js', expect: 1, label: "setAttribute('href', `…${hash}…`)" },
  { file: 'bad-3-bindPopup.js',         expect: 1, label: 'Leaflet bindPopup(`…${observer}…`)' },
  { file: 'bad-4-bare-ident.js',        expect: 1, label: 'innerHTML = name (bare ident, no quote/backtick)' },
  { file: 'bad-5-string-concat.js',     expect: 1, label: 'innerHTML = name + "<b>" (concat)' },
  { file: 'bad-6-bindPopup-concat.js',  expect: 1, label: 'bindPopup("Name: " + observer) (concat)' },
  { file: 'bad-7-outerHTML.js',         expect: 1, label: 'outerHTML sink' },
  { file: 'bad-8-document-write.js',    expect: 1, label: 'document.write template literal' },
  { file: 'bad-9-shamtest-fixture.js',  expect: 1, label: 'sham test (markers only in comments)',
    tests: ['sham-test-fixture-9.js'] },
  { file: 'bad-10-line-level-escape-bypass.js', expect: 1,
    label: '${escapeHtml(role)} ${name} — one wrapped, one raw' },
  { file: 'bad-11-comment-rubber-stamp.js', expect: 1,
    label: 'escapeHtml mentioned only in // comment' },
  { file: 'bad-12-setattr-concat.js',   expect: 1,
    label: 'setAttribute("href", "javascript:" + payload) (concat, no $)' },
  { file: 'bad-13-attr-interp.js',      expect: 1,
    label: 'innerHTML `…title="${observer_name}"…` (N4: interp in quoted attr)' },
  { file: 'bad-14-attr-interp-singlequote.js', expect: 1,
    label: "innerHTML `…title='${observer_name}'…` (N4: single-quoted attr)" },
  { file: 'bad-15-attr-concat.js',      expect: 1,
    label: `innerHTML '…title="' + o.name + '"…' (F4: concat into quoted attr)` },
  { file: 'bad-16-attr-concat-doublequote-pieces.js', expect: 1,
    label: "innerHTML \"…title='\" + observer_name + \"'…\" (F4: mirror of bad-15)" },
  { file: 'bad-17-url-in-string.js',    expect: 1,
    label: `innerHTML '<a href="https://…">' + o.name (F4: // inside a string is not a comment)` },
  // good fixtures: gate MUST pass (exit 0)
  { file: 'good-1-escaped.js', expect: 0, label: 'escapeHtml(${name}) wrapper' },
  { file: 'good-2-tested.js',  expect: 0, label: 'unescaped but DOM-grep-tested in same PR',
    tests: ['test-good-2.js'] },
  { file: 'good-3-catch-block-error.js', expect: 0,
    label: 'catch (e) { ${e.message} } — exception property' },
  { file: 'good-3b-chained-cause.js', expect: 0,
    label: '${error.cause.message} / ${parseError.message} chained error props' },
  { file: 'good-4-tested.js', expect: 0,
    label: 'unescaped sink, REAL test (markers in executable code)',
    tests: ['test-good-4.js'] },
  { file: 'good-5-attr-interp-escaped.js', expect: 0,
    label: 'escapeHtml(${observer_name}) inside a quoted attr (N4 fix no-FP)' },
  { file: 'good-6-attr-concat-escaped.js', expect: 0,
    label: 'escaped concat into quoted attrs + URL string (F4 no-FP)' },
  { file: 'good-7-literal-dollar-brace.js', expect: 0,
    label: "plain '…${name}…' string literal is not an interpolation (F4 no-FP)" },
];

let failed = 0;
for (const c of cases) {
  const target = path.join(FIXTURE_DIR, c.file);
  if (!fs.existsSync(target)) {
    console.error(`FAIL: fixture missing: ${target}`);
    failed++;
    continue;
  }
  const tests = (c.tests || []).map(t => path.join(FIXTURE_DIR, t));
  const env = Object.assign({}, process.env);
  if (tests.length > 0) {
    env.PREFLIGHT_TEST_FILES = tests.join(':');
  } else {
    delete env.PREFLIGHT_TEST_FILES;
  }
  const res = spawnSync('bash', [SCRIPT, '--file', target], {
    env,
    encoding: 'utf8',
  });
  const got = res.status;
  if (got !== c.expect) {
    console.error(`FAIL: ${c.file} (${c.label}) — expected exit ${c.expect}, got ${got}`);
    if (res.stdout) console.error('  stdout:', res.stdout.trim());
    if (res.stderr) console.error('  stderr:', res.stderr.trim());
    failed++;
  } else {
    console.log(`PASS: ${c.file} — ${c.label} (exit ${got})`);
  }
}

// Fix-hint wording. CI's --diff step never sets PREFLIGHT_TEST_FILES, so
// the same-PR DOM-grep test route is dead there. The hint must only offer
// that route when the variable is set and non-empty — otherwise authors
// (and reviewers) assume an existing test covers the sink and CI fails.
function runGate(file, testFiles) {
  const env = Object.assign({}, process.env);
  if (testFiles === undefined) delete env.PREFLIGHT_TEST_FILES;
  else env.PREFLIGHT_TEST_FILES = testFiles;
  return spawnSync('bash', [SCRIPT, '--file', path.join(FIXTURE_DIR, file)], {
    env,
    encoding: 'utf8',
  });
}

const hintCases = [
  { label: 'PREFLIGHT_TEST_FILES unset → no DOM-grep test hint',
    testFiles: undefined, domTestHint: false },
  { label: 'PREFLIGHT_TEST_FILES empty → no DOM-grep test hint',
    testFiles: '', domTestHint: false },
  // test-good-2.js does not name bad-1-template-literal.js, so the sink is
  // still flagged — but the route exists in this run, so the hint stays.
  { label: 'PREFLIGHT_TEST_FILES set (non-covering) → DOM-grep test hint',
    testFiles: path.join(FIXTURE_DIR, 'test-good-2.js'), domTestHint: true },
];

for (const h of hintCases) {
  const res = runGate('bad-1-template-literal.js', h.testFiles);
  const out = res.stdout || '';
  const problems = [];
  if (res.status !== 1) problems.push(`expected exit 1, got ${res.status}`);
  if (out.includes('DOM-grep test') !== h.domTestHint) {
    problems.push(`DOM-grep test hint ${h.domTestHint ? 'missing' : 'present'}`);
  }
  for (const needle of ['escapeHtml', 'textContent', 'PREFLIGHT-XSS-OPTOUT', 'xss-optout label']) {
    if (!out.includes(needle)) problems.push(`hint missing "${needle}"`);
  }
  if (problems.length) {
    console.error(`FAIL: hint — ${h.label}: ${problems.join('; ')}`);
    console.error('  stdout:', out.trim());
    failed++;
  } else {
    console.log(`PASS: hint — ${h.label}`);
  }
}

// Every bad fixture run without test files must omit the dead route.
for (const c of cases.filter(c => c.expect === 1 && !c.tests)) {
  const res = runGate(c.file, undefined);
  if (res.status !== 1 || (res.stdout || '').includes('DOM-grep test')) {
    console.error(`FAIL: hint — ${c.file} without PREFLIGHT_TEST_FILES mentions DOM-grep test (exit ${res.status})`);
    console.error('  stdout:', (res.stdout || '').trim());
    failed++;
  } else {
    console.log(`PASS: hint — ${c.file} omits DOM-grep test route in CI mode`);
  }
}

// --diff (the CI step) scans the added lines of public/ and admin-console/
// (the gateway admin console, served on its own) and of nothing else.
// Each case is a throwaway git repo: a base commit (README plus the clean
// files in opts.base), then one commit that git-mv's each [from, to] in
// opts.moves, appends the bad-1 sink to each path in rels and calls
// opts.change; the gate runs --diff <base> (or opts.against). Rename detection and path quoting are forced on (as env
// config, which the gate's own git -c / flags override), so the rename and
// non-ASCII cases do not depend on the caller's git config (#1683).
const CLEAN_LINES = Array.from({ length: 30 }, (_, i) => `var keep${i} = ${i}; // clean line`);
const CLEAN = CLEAN_LINES.join('\n') + '\n';
function diffGate(rels, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xss-diff-'));
  const env = Object.assign({}, process.env, {
    XSS_ALLOWLIST: path.resolve(__dirname, 'scripts/check-xss-sinks.allowlist.txt'),
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'diff.renames', GIT_CONFIG_VALUE_0: 'true',
    GIT_CONFIG_KEY_1: 'core.quotePath', GIT_CONFIG_VALUE_1: 'true',
  });
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'PREFLIGHT_TEST_FILES', 'PREFLIGHT_PR_BODY', 'PREFLIGHT_PR_LABELS']) delete env[k];
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
    return r.stdout.trim();
  };
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'README'), 'base\n');
    git('add', 'README');
    for (const rel of opts.base || []) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), CLEAN);
      git('add', rel);
    }
    for (const [rel, target] of opts.links || []) {
      fs.symlinkSync(target, path.join(dir, rel));
      git('add', rel);
    }
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    for (const [from, to] of opts.moves || []) {
      fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
      git('mv', from, to);
    }
    const sink = fs.readFileSync(path.join(FIXTURE_DIR, 'bad-1-template-literal.js'));
    for (const rel of rels) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.appendFileSync(path.join(dir, rel), sink);
      git('add', rel);
    }
    if (opts.change) opts.change({ dir, git, sink, env });
    git('commit', '-q', '-m', 'sinks');
    return spawnSync('bash', [SCRIPT, '--diff', opts.against || base], { cwd: dir, env, encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const diffCases = [
  { label: '--diff flags a sink added under admin-console/',
    rels: ['admin-console/console.js'], expect: 1, flagged: ['admin-console/console.js:6:'] },
  { label: '--diff flags a sink added in an admin-console/ page',
    rels: ['admin-console/index.html'], expect: 1, flagged: ['admin-console/index.html:6:'] },
  { label: '--diff still flags public/, and leaves other paths alone',
    rels: ['public/nodes.js', 'admin-console/session.js', 'tools/x.js'], expect: 1,
    flagged: ['public/nodes.js:6:', 'admin-console/session.js:6:'], notFlagged: ['tools/x.js'] },
  { label: '--diff scans nothing outside public/ and admin-console/',
    rels: ['tools/x.js', 'cmd/admin-console/x.js', 'public-x/x.js', 'admin-consoles/x.js'], expect: 0, flagged: [],
    notFlagged: ['tools/x.js', 'cmd/admin-console/x.js', 'public-x/x.js', 'admin-consoles/x.js'] },
  // #1683: a rename (status R) and a quoted non-ASCII path used to be skipped.
  { label: '--diff flags a sink added to a renamed file',
    base: ['public/old.js'], moves: [['public/old.js', 'public/new.js']],
    rels: ['public/new.js'], expect: 1, flagged: [`public/new.js:${CLEAN_LINES.length + 6}:`] },
  { label: '--diff flags a sink added to a file moved into scope',
    base: ['tools/console.js'], moves: [['tools/console.js', 'admin-console/console.js']],
    rels: ['admin-console/console.js'], expect: 1, flagged: [`admin-console/console.js:${CLEAN_LINES.length + 6}:`] },
  { label: '--diff passes a pure rename of a clean file',
    base: ['public/old.js'], moves: [['public/old.js', 'public/renamed.js']],
    rels: [], expect: 0, flagged: [] },
  { label: '--diff flags a sink in a file with a non-ASCII name',
    rels: ['public/nøde-ü.js'], expect: 1, flagged: ['public/nøde-ü.js:6:'] },
  // git quotes these names whatever core.quotePath says.
  { label: '--diff flags a sink in files with a quote, a backslash and a line break in the name',
    rels: ['public/a"b.js', 'public/a\\b.js', 'public/a\nb.js'], expect: 1,
    flagged: ['public/a"b.js:6:', 'public/a\\b.js:6:', 'public/a?b.js:6:'] },
  // Written to the index, since macOS refuses such a file name on disk.
  { label: '--diff flags a sink in a file whose name is not valid UTF-8',
    rels: [], expect: 1, flagged: [], says: /public\/.{1,4}\.js:6:/,
    change: ({ dir, git, sink, env }) => {
      fs.writeFileSync(path.join(dir, 'blob'), sink);
      const id = git('hash-object', '-w', 'blob');
      const r = spawnSync('git', ['update-index', '-z', '--index-info'], { cwd: dir, env,
        input: Buffer.concat([Buffer.from(`100644 ${id}\tpublic/`), Buffer.from([0xff]), Buffer.from('.js\0')]) });
      if (r.status !== 0) throw new Error('update-index: ' + r.stderr);
    } },
  { label: '--diff flags a sink in a file with a NUL byte, which git calls binary',
    rels: [], expect: 1, flagged: ['public/nul.js:7:'],
    change: ({ dir, git, sink }) => {
      fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'public/nul.js'), Buffer.concat([Buffer.from('// \0\n'), sink]));
      git('add', 'public/nul.js');
    } },
  { label: '--diff flags a sink that .gitattributes marks as binary',
    rels: ['public/x.js'], expect: 1, flagged: ['public/x.js:6:'],
    change: ({ dir, git }) => {
      fs.writeFileSync(path.join(dir, '.gitattributes'), 'public/*.js -diff\n');
      git('add', '.gitattributes');
    } },
  { label: '--diff flags a sink in a file that replaces a symlink',
    base: ['public/real.js'], links: [['public/link.js', 'real.js']],
    rels: [], expect: 1, flagged: ['public/link.js:6:'],
    change: ({ dir, git, sink }) => {
      fs.rmSync(path.join(dir, 'public/link.js'));
      fs.writeFileSync(path.join(dir, 'public/link.js'), sink);
      git('add', 'public/link.js');
    } },
  // #1702: the static server also serves .mjs, .htm and .svg (an SVG can
  // hold a <script>), and an upper-case extension; each one is scanned.
  { label: '--diff flags a sink added in a .mjs module',
    rels: ['public/mod.mjs'], expect: 1, flagged: ['public/mod.mjs:6:'] },
  { label: '--diff flags a sink added in a .htm page',
    rels: ['admin-console/page.htm'], expect: 1, flagged: ['admin-console/page.htm:6:'] },
  { label: '--diff flags a sink added in an .svg image',
    rels: ['public/img/x.svg'], expect: 1, flagged: ['public/img/x.svg:6:'] },
  { label: '--diff flags sinks in files with upper- or mixed-case extensions',
    rels: ['public/A.JS', 'public/B.MJS', 'public/C.HTML', 'public/D.HTM', 'public/E.SVG', 'admin-console/f.Js'], expect: 1,
    flagged: ['public/A.JS:6:', 'public/B.MJS:6:', 'public/C.HTML:6:', 'public/D.HTM:6:', 'public/E.SVG:6:', 'admin-console/f.Js:6:'] },
  { label: '--diff still leaves other extensions under public/ alone',
    rels: ['public/x.json', 'public/x.css', 'public/x.jsx', 'public/x.svgz', 'public/x.js.map', 'public/x.htmlx'], expect: 0, flagged: [],
    notFlagged: ['public/x.json', 'public/x.css', 'public/x.jsx', 'public/x.svgz', 'public/x.js.map', 'public/x.htmlx'] },
  { label: '--diff fails when it cannot compare with the base',
    rels: ['public/x.js'], against: 'no-such-base', expect: 2, flagged: [] },
];

for (const c of diffCases) {
  let res;
  try { res = diffGate(c.rels, c); } catch (e) { console.error(`FAIL: ${c.label} — ${e.message}`); failed++; continue; }
  const out = res.stdout || '';
  const problems = [];
  if (res.status !== c.expect) problems.push(`expected exit ${c.expect}, got ${res.status}`);
  for (const f of c.flagged) if (!out.includes('❌ ' + f)) problems.push(`${f} not flagged`);
  if (c.says && !c.says.test(out)) problems.push(`${c.says} not in the output`);
  for (const f of c.notFlagged || []) if (out.includes(f)) problems.push(`${f} scanned`);
  if (problems.length) {
    console.error(`FAIL: ${c.label}: ${problems.join('; ')}`);
    console.error('  stdout:', out.trim());
    if (res.stderr) console.error('  stderr:', res.stderr.trim());
    failed++;
  } else {
    console.log(`PASS: ${c.label} (exit ${res.status})`);
  }
}

// #1702: --diff now scans .svg, so every SVG already shipped under public/
// and admin-console/ must pass the gate as a whole file (a later edit puts
// its lines in the diff). None of them holds a script, an on* handler or a
// link today.
const svgs = spawnSync('git', ['ls-files', '-z', '--', 'public', 'admin-console'], { cwd: __dirname, encoding: 'utf8' })
  .stdout.split('\0').filter(f => /\.svg$/i.test(f));
if (svgs.length === 0) {
  console.error('FAIL: no SVG found under public/ (git ls-files)');
  failed++;
}
for (const rel of svgs) {
  const env = Object.assign({}, process.env, { XSS_ALLOWLIST: path.resolve(__dirname, 'scripts/check-xss-sinks.allowlist.txt') });
  for (const k of ['PREFLIGHT_TEST_FILES', 'PREFLIGHT_PR_BODY', 'PREFLIGHT_PR_LABELS']) delete env[k];
  const res = spawnSync('bash', [SCRIPT, '--file', path.join(__dirname, rel)], { env, encoding: 'utf8' });
  if (res.status !== 0) {
    console.error(`FAIL: ${rel} — expected the gate to pass it, got exit ${res.status}`);
    console.error('  stdout:', (res.stdout || '').trim());
    failed++;
  } else {
    console.log(`PASS: ${rel} passes the gate`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} assertion(s) failed.`);
  process.exit(1);
}
console.log('\nAll preflight-xss-gate assertions passed.');
