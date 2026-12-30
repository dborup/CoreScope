#!/usr/bin/env node
/*
 * scripts/test-ci-light-drafts.js: gates the light-CI-on-drafts rules in
 * .github/workflows/deploy.yml (CI-cost plan after the 2026-12-06 Actions block).
 *
 * Reads the workflow as text (no YAML dependency) and evaluates the real
 * `${{ }}` expressions against simulated events, so it checks behaviour and
 * not only spelling:
 *   1. The shared `full-ci-guard` anchor sits on exactly the heavy jobs and the
 *      aggregates, and on none of the light jobs.
 *   2. A draft PR without `full-ci` skips every heavy job and every job that
 *      needs one. Push, workflow_dispatch, ready PRs and `full-ci` drafts run them.
 *   3. pull_request types include ready_for_review and NOT labeled: a label
 *      must not restart a full run; full-ci is a sticky opt-in for the next push.
 *   4. Only PR pushes cancel a started run. Master pushes share one group and let the
 *      started run finish. Tag runs never share a group with master.
 *   5. paths-ignore is exactly the info site on push and pull_request.
 *
 * Usage: node scripts/test-ci-light-drafts.js [path/to/deploy.yml]
 */
'use strict';
const fs = require('fs');
const path = require('path');

const file = process.argv[2] || path.join(__dirname, '..', '.github', 'workflows', 'deploy.yml');
const src = fs.readFileSync(file, 'utf8');
let pass = 0, fail = 0;
function check(name, cond, info) {
  if (cond) { console.log('PASS', name); pass++; }
  else { console.error('FAIL', name, info === undefined ? '' : info); fail++; }
}

const HEAVY = ['go-server-1', 'go-server-2', 'go-server-3', 'e2e-test-1a', 'e2e-test-1b', 'e2e-test-2a', 'e2e-test-2b', 'e2e-test-3a', 'e2e-test-3b'];
const AGGREGATES = ['go-test', 'e2e-report', 'build-and-publish'];
const LIGHT = ['go-shards-check', 'js-test', 'go-ingestor', 'go-libraries', 'script-test', 'image-check'];
const ANCHOR = 'full-ci-guard';

// ── Minimal workflow text parsing ─────────────────────────────────────────
const jobsAt = src.indexOf('\njobs:\n');
const jobNames = [...src.slice(jobsAt).matchAll(/^  ([a-z][a-z0-9-]*):[ \t]*$/gm)].map(m => m[1]);
function job(name) {
  const marker = `\n  ${name}:\n`;
  const start = src.indexOf(marker, jobsAt);
  if (start < 0) throw new Error(`missing job ${name}`);
  const rest = src.slice(start + marker.length);
  const next = rest.search(/\n  [a-z][a-z0-9-]*:[ \t]*\n/);
  return next < 0 ? rest : rest.slice(0, next);
}
// Job-level `if:` as raw text: a single line, or a `|` block indented 6 spaces.
function rawIf(body) {
  const m = body.match(/^    if:[ \t]*(.*)$/m);
  if (!m) return null;
  if (m[1].trim() !== '|') return m[1].trim();
  const after = body.slice(body.indexOf(m[0]) + m[0].length + 1);
  return after.split('\n').filter((l, i, a) => a.slice(0, i + 1).every(x => /^      /.test(x) || x === '')).join(' ').trim();
}
function needs(body) {
  const m = body.match(/^    needs: \[([^\]]*)\]$/m);
  return m ? m[1].split(',').map(s => s.trim()) : [];
}
const anchorDefs = [...src.matchAll(new RegExp(`&${ANCHOR} (.*)$`, 'gm'))];
const anchorExpr = anchorDefs.length === 1 ? anchorDefs[0][1].trim() : null;
// Resolve `*full-ci-guard` / `&full-ci-guard <expr>` to the expression text.
function resolvedIf(name) {
  const raw = rawIf(job(name));
  if (raw === null) return null;
  if (raw === `*${ANCHOR}` || raw.startsWith(`&${ANCHOR} `)) return anchorExpr;
  return raw;
}
function usesGuard(name) {
  const raw = rawIf(job(name));
  return raw === `*${ANCHOR}` || (raw || '').startsWith(`&${ANCHOR} `);
}

// ── Tiny evaluator for the GitHub expressions used here ───────────────────
// GitHub compares strings case-insensitively (==, and contains() on an array);
// this evaluator compares array elements and == case-sensitively. The test is
// therefore stricter than GitHub: e.g. a 'Full-CI' label in the guard fails
// here but would behave the same on GitHub. Keep the guard spelled 'full-ci'.
function evaluate(expr, github) {
  let body = String(expr).trim();
  const wrapped = body.match(/^\$\{\{([\s\S]*)\}\}$/);
  if (wrapped) body = wrapped[1];
  const js = body
    .replace(/github\.event\.pull_request\.labels\.\*\.name/g, '((github.event.pull_request||{}).labels||[]).map(l => l.name)')
    .replace(/github\.event\.pull_request\.(draft|number)/g, '(github.event.pull_request||{}).$1');
  if (/[;`]|=>|\bfunction\b/.test(body)) throw new Error('unexpected expression: ' + body);
  // eslint-disable-next-line no-new-func
  const fn = new Function('github', 'cancelled', 'success', 'always', 'contains', 'startsWith', 'format', 'return (' + js + ');');
  return fn(github, () => false, () => true, () => true,
    (hay, needle) => Array.isArray(hay) ? hay.includes(needle) : String(hay).toLowerCase().includes(String(needle).toLowerCase()),
    (s, p) => String(s).toLowerCase().startsWith(String(p).toLowerCase()),
    (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => a[i]));
}
const REPO = 'Kpa-clawbot/CoreScope';
const pr = (draft, labels = [], action = 'synchronize') => ({
  event_name: 'pull_request', ref: 'refs/pull/7/merge', ref_name: '7/merge', repository: REPO,
  event: { action, pull_request: { number: 7, draft, labels: labels.map(name => ({ name })) } },
});
const push = ref => ({ event_name: 'push', ref, ref_name: ref.replace(/^refs\/(heads|tags)\//, ''), repository: REPO, event: {} });
const dispatch = ref => ({ ...push(ref), event_name: 'workflow_dispatch' });

// ── 1. Guard placement ────────────────────────────────────────────────────
check('exactly one full-ci-guard anchor definition', anchorDefs.length === 1, anchorDefs.length);
if (anchorExpr) {
  check('guard keeps !cancelled() so aggregates stay fail-closed', /!cancelled\(\)/.test(anchorExpr), anchorExpr);
  check('guard reads draft + full-ci label',
    anchorExpr.includes('github.event.pull_request.draft') && anchorExpr.includes("'full-ci'"), anchorExpr);
}
for (const name of [...HEAVY, ...AGGREGATES]) check(`${name} carries the full-ci guard`, usesGuard(name), rawIf(job(name)));
for (const name of LIGHT) check(`${name} (light) has no job-level if`, rawIf(job(name)) === null, rawIf(job(name)));
const guarded = jobNames.filter(usesGuard).sort();
check('guard is on exactly the heavy jobs and aggregates',
  JSON.stringify(guarded) === JSON.stringify([...HEAVY, ...AGGREGATES].sort()), guarded.join(','));
for (const name of HEAVY) check(`${name} starts independently (no needs)`, needs(job(name)).length === 0);

// ── 2. Behaviour per event ────────────────────────────────────────────────
const FULL = [...HEAVY, ...AGGREGATES];
const runs = name => github => { const e = resolvedIf(name); return e === null ? true : !!evaluate(e, github); };
const heavyClosure = new Set(FULL);
let grew = true;
while (grew) {
  grew = false;
  for (const name of jobNames) if (!heavyClosure.has(name) && needs(job(name)).some(n => heavyClosure.has(n))) { heavyClosure.add(name); grew = true; }
}
const scenarios = [
  ['draft PR', pr(true), false],
  ['draft PR labelled for another reason', pr(true, ['bug']), false],
  ['draft PR with full-ci (next push)', pr(true, ['full-ci']), true],
  ['ready PR', pr(false), true],
  ['ready_for_review', pr(false, [], 'ready_for_review'), true],
  ['push to master', push('refs/heads/master'), true],
  ['workflow_dispatch on master', dispatch('refs/heads/master'), true],
  ['workflow_dispatch on a v-tag', dispatch('refs/tags/v3.9.0'), true],
];
for (const [label, github, full] of scenarios) {
  for (const name of FULL) check(`${label}: ${name} ${full ? 'runs' : 'skipped'}`, runs(name)(github) === full);
  for (const name of LIGHT) check(`${label}: ${name} runs`, runs(name)(github) === true);
}
for (const name of [...heavyClosure].filter(n => !FULL.includes(n))) {
  check(`draft PR: ${name} (needs a heavy job) is skipped`, runs(name)(pr(true)) === false, resolvedIf(name));
}

// ── 3. Triggers ───────────────────────────────────────────────────────────
const onBlock = src.slice(src.indexOf('\non:\n'), src.indexOf('\npermissions:'));
const trigger = key => { const m = onBlock.match(new RegExp(`\\n  ${key}:\\n((?:    .*\\n|\\n)*)`)); return m ? m[1] : ''; };
const typesLine = trigger('pull_request').match(/^    types: \[([^\]]*)\]$/m);
const types = typesLine ? typesLine[1].split(',').map(s => s.trim()) : [];
check('pull_request types are opened, synchronize, reopened, ready_for_review',
  JSON.stringify(types) === JSON.stringify(['opened', 'synchronize', 'reopened', 'ready_for_review']), types.join(','));
check('pull_request types do NOT include labeled (a label must not restart a full run)',
  typesLine !== null && !types.includes('labeled'), types.join(','));
check('push still only on master (tags belong to release-fast-path.yml)', /^    branches: \[master\]$/m.test(trigger('push')) && !/tags:/.test(trigger('push')));

// ── 4. Concurrency ────────────────────────────────────────────────────────
const conc = src.match(/^concurrency:\n  group: (.*)\n  cancel-in-progress: (.*)$/m);
check('workflow-level concurrency present', !!conc);
if (conc) {
  const group = g => String(evaluate(conc[1].replace(/^ci-\$\{\{(.*)\}\}$/, "${{ format('ci-{0}', $1) }}"), g));
  const cancel = g => evaluate(conc[2], g) === true;
  check('PR runs cancel in progress', cancel(pr(true)) && cancel(pr(false)));
  check('PR group is per PR number', group(pr(false)) === 'ci-7', group(pr(false)));
  check('master push lets the started master run finish', !cancel(push('refs/heads/master')));
  check('master pushes share one group, so only one runs and the newest waits',
    group(push('refs/heads/master')) === 'ci-refs/heads/master', group(push('refs/heads/master')));
  check('tag runs are never cancelled', !cancel(dispatch('refs/tags/v3.9.0')) && !cancel(push('refs/tags/v3.9.0')));
  check('workflow_dispatch on master is not cancel-in-progress', !cancel(dispatch('refs/heads/master')));
  check('tag group differs from the master group',
    group(dispatch('refs/tags/v3.9.0')) !== group(push('refs/heads/master')), group(dispatch('refs/tags/v3.9.0')));
}

// ── 5. paths-ignore ───────────────────────────────────────────────────────
// docs/** and **/*.md are deliberately NOT ignored: Go and JS tests in this
// workflow read docs/api-spec.md, docs/deployment.md, docs/user-guide/*.md,
// README.md and vendored README.md files, so a docs-only change can fail CI.
for (const key of ['push', 'pull_request']) {
  const m = trigger(key).match(/^    paths-ignore:\n((?:      - .*\n)+)/m);
  const list = m ? [...m[1].matchAll(/- '([^']*)'/g)].map(x => x[1]) : [];
  check(`${key} paths-ignore is exactly sites/meshview-info/**`,
    JSON.stringify(list) === JSON.stringify(['sites/meshview-info/**']), list.join(','));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
