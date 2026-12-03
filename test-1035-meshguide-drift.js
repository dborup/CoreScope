#!/usr/bin/env node
/* test-1035-meshguide-drift.js — #1035 M4: the drift check for the vendored
   meshguide.dk scope files (scripts/meshguide-drift.mjs) and the regenerate
   path of the update procedure (scripts/gen-scope-guide.mjs --meshguide).

   Offline: every "upstream" and "live" side is a fixture directory built
   here from the vendored files with one change, or a local HTTP server on
   127.0.0.1 serving such a directory. Nothing reaches the network.

   Relates to #1035. */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = __dirname;
const MG = path.join(ROOT, 'internal/scopeguide/meshguide');
const DRIFT = path.join(ROOT, 'scripts/meshguide-drift.mjs');
const GEN = path.join(ROOT, 'scripts/gen-scope-guide.mjs');
const PIN = '9a5d7f5fd210d863067f87581e75eaf562327d71';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-drift-'));
let seq = 0;
// fixture copies the vendored directory and applies edit(dir) to the copy.
function fixture(edit) {
  const dir = path.join(TMP, 'fx' + (seq++));
  fs.cpSync(MG, dir, { recursive: true });
  if (edit) edit(dir);
  return dir;
}
const readJ = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const writeJ = (dir, f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
const SQUARE = { type: 'Polygon', coordinates: [[[9.0, 56.0], [9.1, 56.0], [9.1, 56.1], [9.0, 56.1], [9.0, 56.0]]] };

// runAsync runs a script without blocking the event loop (the HTTP tests
// serve from this process).
function runAsync(script, args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], { cwd: ROOT });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const drift = (...args) => spawnSync(process.execPath, [DRIFT, ...args], { cwd: ROOT, encoding: 'utf8' });
const gen = (...args) => spawnSync(process.execPath, [GEN, ...args], { cwd: ROOT, encoding: 'utf8' });

// serve answers GET /raw/<ref>/<file> from routes[ref] (a directory) and
// GET /api/repos/twinoak/meshguide.dk/commits/<ref> with {sha}; overrides
// maps a path to [status, body].
function serve(routes, heads, overrides = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    if (overrides[req.url]) { res.writeHead(overrides[req.url][0]); res.end(overrides[req.url][1]); return; }
    let m = req.url.match(/^\/api\/repos\/twinoak\/meshguide\.dk\/commits\/([^/]+)$/);
    if (m && heads[m[1]]) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ sha: heads[m[1]] })); return; }
    m = req.url.match(/^\/raw\/([^/]+)\/(.+)$/);
    if (m && routes[m[1]]) {
      const p = path.join(routes[m[1]], m[2]);
      if (!p.startsWith(routes[m[1]] + path.sep) || !fs.existsSync(p)) { res.writeHead(404); res.end('404: Not Found'); return; }
      res.writeHead(200); res.end(fs.readFileSync(p)); return;
    }
    res.writeHead(404); res.end('404: Not Found');
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, hits, base: `http://127.0.0.1:${srv.address().port}` })));
}

(async () => {
  console.log('── #1035 M4 meshguide drift check');
  const mod = await import(pathToFileURL(DRIFT).href);

  // ── the comparison, as a pure function ───────────────────────────────
  await test('identical: the pin against a copy of itself has no differences', () => {
    const a = mod.loadDir(MG), b = mod.loadDir(fixture());
    const d = mod.compare(a, b);
    assert.strictEqual(mod.countDifferences(d), 0, JSON.stringify(d));
    assert.match(mod.formatSection('pinned → upstream', d), /identical/);
  });

  await test('a scope added upstream is listed as added, with its name', () => {
    const dir = fixture((d) => { const r = readJ(d, 'regions.json'); r['dk-test'] = { name: 'Testby', geometry: SQUARE }; writeJ(d, 'regions.json', r); });
    const d = mod.compare(mod.loadDir(MG), mod.loadDir(dir));
    assert.deepStrictEqual(d.scopes.added, [{ key: 'dk-test', name: 'Testby' }]);
    assert.deepStrictEqual(d.scopes.removed, []);
    assert.deepStrictEqual(d.scopes.changed, []);
    assert.deepStrictEqual(d.files.changed, ['regions.json']);
    const text = mod.formatSection('pinned → upstream', d);
    assert.match(text, /^ {4}\+ dk-test {2}"Testby"$/m, text);
  });

  await test('a scope removed, and one whose polygon or name changed, are listed as such', () => {
    const dir = fixture((d) => {
      const r = readJ(d, 'regions.json');
      delete r['dk-bhm'];
      r['dk-vj'].geometry = SQUARE;
      r['dk-fyn'].name = 'Fyn (ny)';
      writeJ(d, 'regions.json', r);
    });
    const d = mod.compare(mod.loadDir(MG), mod.loadDir(dir));
    assert.deepStrictEqual(d.scopes.removed.map((x) => x.key), ['dk-bhm']);
    assert.deepStrictEqual(d.scopes.changed, [
      { key: 'dk-fyn', what: ['name "Fyn" → "Fyn (ny)"'] },
      { key: 'dk-vj', what: ['polygon'] },
    ]);
    const text = mod.formatSection('x', d);
    assert.match(text, /^ {4}- dk-bhm /m);
    assert.match(text, /^ {4}~ dk-vj {2}polygon$/m);
  });

  await test('a postnummer moved from fyn.json to sjaelland.json is listed as moved, not added and removed', () => {
    const dir = fixture((d) => {
      const fyn = readJ(d, 'postnumre/fyn.json'), sj = readJ(d, 'postnumre/sjaelland.json');
      sj.dk5000 = fyn.dk5000; delete fyn.dk5000;
      writeJ(d, 'postnumre/fyn.json', fyn); writeJ(d, 'postnumre/sjaelland.json', sj);
    });
    const d = mod.compare(mod.loadDir(MG), mod.loadDir(dir));
    assert.deepStrictEqual(d.postnumre.added, []);
    assert.deepStrictEqual(d.postnumre.removed, []);
    assert.deepStrictEqual(d.postnumre.changed, [{ key: 'dk5000', what: ['moved postnumre/fyn.json → postnumre/sjaelland.json'] }]);
    assert.match(mod.formatSection('x', d), /^ {4}~ dk5000 {2}moved postnumre\/fyn\.json → postnumre\/sjaelland\.json$/m);
  });

  await test('a postnummer whose border moved, one added and one removed are each listed', () => {
    const dir = fixture((d) => {
      const fyn = readJ(d, 'postnumre/fyn.json');
      fyn.dk5200.geometry = SQUARE;
      fyn.dk5999 = { name: 'dk5999', geometry: SQUARE };
      delete fyn.dk5985;
      writeJ(d, 'postnumre/fyn.json', fyn);
    });
    const d = mod.compare(mod.loadDir(MG), mod.loadDir(dir));
    assert.deepStrictEqual(d.postnumre.added, [{ key: 'dk5999', file: 'postnumre/fyn.json' }]);
    assert.deepStrictEqual(d.postnumre.removed, [{ key: 'dk5985', file: 'postnumre/fyn.json' }]);
    assert.deepStrictEqual(d.postnumre.changed, [{ key: 'dk5200', what: ['polygon'] }]);
  });

  await test('a new postnummer file in index.json is listed, with its postnumre as added', () => {
    const dir = fixture((d) => {
      const idx = readJ(d, 'postnumre/index.json');
      idx.files.push({ key: 'jylland', file: 'jylland.json', bbox: [8, 54.5, 11, 57.8], count: 1 });
      writeJ(d, 'postnumre/index.json', idx);
      writeJ(d, 'postnumre/jylland.json', { dk8000: { name: 'dk8000', geometry: SQUARE } });
    });
    const d = mod.compare(mod.loadDir(MG), mod.loadDir(dir));
    assert.deepStrictEqual(d.files.added, ['postnumre/jylland.json']);
    assert.deepStrictEqual(d.postnumre.added, [{ key: 'dk8000', file: 'postnumre/jylland.json' }]);
  });

  await test('a change to the engine (lib/scopes.js) is flagged for code review', () => {
    const dir = fixture((d) => fs.appendFileSync(path.join(d, 'lib/scopes.js'), '\n// changed\n'));
    const d = mod.compare(mod.loadDir(MG), mod.loadDir(dir));
    assert.deepStrictEqual(d.files.changed, ['lib/scopes.js']);
    assert.strictEqual(d.engineChanged, true);
    assert.match(mod.formatSection('x', d), /lib\/scopes\.js changed/);
    assert.strictEqual(mod.countDifferences(d), 1);
  });

  // ── the CLI on fixture directories ───────────────────────────────────
  await test('CLI: identical upstream and live give exit 0 and say so', () => {
    const r = drift('--upstream-dir', fixture(), '--live-dir', fixture());
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /pinned: +9a5d7f5fd210/);
    assert.match(r.stdout, /pinned → upstream[^\n]*\n {2}identical/);
    assert.match(r.stdout, /pinned → live[^\n]*\n {2}identical/);
  });

  await test('CLI: upstream drift gives exit 1 and a readable diff', () => {
    const up = fixture((d) => { const r = readJ(d, 'regions.json'); r['dk-test'] = { name: 'Testby', geometry: SQUARE }; writeJ(d, 'regions.json', r); });
    const r = drift('--upstream-dir', up, '--no-live');
    assert.strictEqual(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /pinned → upstream[^\n]*: 1 difference/);
    assert.match(r.stdout, /\+ dk-test {2}"Testby"/);
    assert.match(r.stdout, /UPDATING|update the pin/i);
  });

  await test('CLI: the live site (sync_areas.py\'s source) diverging from the pin is reported on its own', () => {
    const live = path.join(TMP, 'live' + (seq++));
    fs.mkdirSync(live);
    const r0 = readJ(MG, 'regions.json'); delete r0['dk-randers']; writeJ(live, 'regions.json', r0);
    const r = drift('--upstream-dir', fixture(), '--live-dir', live);
    assert.strictEqual(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /pinned → upstream[^\n]*\n {2}identical/);
    assert.match(r.stdout, /pinned → live \(regions\.json[^\n]*: 1 difference/);
    assert.match(r.stdout, /- dk-randers /);
    assert.doesNotMatch(r.stdout.split('pinned → live')[1], /lib\/scopes\.js|postnumre/, 'live compares regions.json only');
    assert.match(r.stdout, /upstream matches the pin/);
    assert.doesNotMatch(r.stdout, /To update the pin/, 'nothing to vendor while upstream equals the pin');
  });

  await test('CLI: a pinned file that no longer matches its recorded hash is an error (exit 2)', () => {
    const pinned = fixture((d) => fs.appendFileSync(path.join(d, 'regions.json'), ' '));
    const r = drift('--pinned', pinned, '--upstream-dir', fixture(), '--no-live');
    assert.strictEqual(r.status, 2, r.stderr + r.stdout);
    assert.match(r.stderr, /regions\.json.*does not match/);
  });

  await test('the live base is the one sync_areas.py reads (DEFAULT_BASE)', () => {
    const py = fs.readFileSync(path.join(ROOT, 'ops/meshguide-sync/sync_areas.py'), 'utf8');
    const m = py.match(/^DEFAULT_BASE = "([^"]+)"$/m);
    assert.ok(m, 'DEFAULT_BASE in sync_areas.py');
    assert.strictEqual(mod.LIVE_BASE, m[1]);
  });

  await test('the pin is read from the generator (commit and file list), not repeated', async () => {
    const g = await import(pathToFileURL(GEN).href);
    assert.strictEqual(mod.pin().commit, PIN);
    assert.strictEqual(mod.pin().commit, g.UPSTREAM.commit);
    assert.deepStrictEqual(mod.pin().files, g.VENDORED);
  });

  // ── the CLI over HTTP (a local server stands in for GitHub) ──────────
  await test('HTTP: resolves the ref to a commit, fetches the files at that commit, and --save writes them byte-identical', async () => {
    const up = fixture((d) => { const r = readJ(d, 'regions.json'); r['dk-test'] = { name: 'Testby', geometry: SQUARE }; writeJ(d, 'regions.json', r); });
    const head = 'b'.repeat(40);
    const s = await serve({ [head]: up, live: MG }, { main: head });
    const save = path.join(TMP, 'save' + (seq++));
    try {
      const r = await runAsync(DRIFT, ['--github-api', s.base + '/api', '--upstream-raw', s.base + '/raw', '--live-base', s.base + '/raw/live', '--save', save]);
      assert.strictEqual(r.status, 1, r.stderr + r.stdout);
      assert.match(r.stdout, new RegExp('upstream: +github\\.com/twinoak/meshguide\\.dk @ main \\(' + head.slice(0, 12)));
      assert.match(r.stdout, /\+ dk-test/);
      assert.ok(s.hits.includes(`/raw/${head}/regions.json`), 'fetched at the resolved commit: ' + s.hits.join(' '));
      assert.ok(s.hits.includes('/raw/live/regions.json'), 'live regions.json fetched');
      for (const f of ['lib/scopes.js', 'regions.json', 'postnumre/index.json', 'postnumre/fyn.json', 'postnumre/sjaelland.json', 'LICENSE']) {
        assert.ok(fs.readFileSync(path.join(save, f)).equals(fs.readFileSync(path.join(up, f))), f);
      }
      assert.match(r.stdout, new RegExp(head));
    } finally { s.srv.close(); }
  });

  await test('HTTP: a vendored file gone upstream (404) is reported as removed, not as an error', async () => {
    const head = 'c'.repeat(40);
    const s = await serve({ [head]: MG, live: MG }, { main: head }, { [`/raw/${head}/LICENSE`]: [404, '404: Not Found'] });
    try {
      const r = await runAsync(DRIFT, ['--github-api', s.base + '/api', '--upstream-raw', s.base + '/raw', '--live-base', s.base + '/raw/live']);
      assert.strictEqual(r.status, 1, r.stderr + r.stdout);
      assert.match(r.stdout, /- LICENSE/);
    } finally { s.srv.close(); }
  });

  await test('HTTP: a server error is exit 2 with a message, and no report', async () => {
    const head = 'd'.repeat(40);
    const s = await serve({ [head]: MG, live: MG }, { main: head }, { [`/raw/${head}/regions.json`]: [500, 'boom'] });
    try {
      const r = await runAsync(DRIFT, ['--github-api', s.base + '/api', '--upstream-raw', s.base + '/raw', '--live-base', s.base + '/raw/live']);
      assert.strictEqual(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /regions\.json.*500/);
      assert.doesNotMatch(r.stdout, /pinned → upstream/);
    } finally { s.srv.close(); }
  });

  await test('HTTP: a ref the API cannot resolve is exit 2', async () => {
    const s = await serve({}, {});
    try {
      const r = await runAsync(DRIFT, ['--github-api', s.base + '/api', '--upstream-raw', s.base + '/raw', '--no-live', '--ref', 'nope']);
      assert.strictEqual(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /nope/);
    } finally { s.srv.close(); }
  });

  // ── the regenerate path of the update procedure ──────────────────────
  await test('regenerate: --meshguide DIR is deterministic and follows the candidate files', () => {
    const cand = fixture((d) => { const r = readJ(d, 'regions.json'); r['dk-test'] = { name: 'Testby', geometry: SQUARE }; writeJ(d, 'regions.json', r); });
    const a = path.join(TMP, 'genA'), b = path.join(TMP, 'genB');
    for (const out of [a, b]) {
      const r = gen('--meshguide', cand, '--out', out);
      assert.strictEqual(r.status, 0, r.stderr);
    }
    const ta = fs.readFileSync(path.join(a, 'scopeguide-table.json'));
    assert.ok(ta.equals(fs.readFileSync(path.join(b, 'scopeguide-table.json'))), 'two runs, same table bytes');
    assert.ok(fs.readFileSync(path.join(a, 'testdata/conformance.json')).equals(fs.readFileSync(path.join(b, 'testdata/conformance.json'))), 'same conformance bytes');
    const head = JSON.parse(ta.toString());
    assert.ok(head.universe.includes('dk-test'), 'the candidate\'s new scope is in the universe');
    assert.notStrictEqual(head.upstream.files['regions.json'], JSON.parse(fs.readFileSync(path.join(ROOT, 'internal/scopeguide/scopeguide-table.json'))).upstream.files['regions.json'], 'hash of the candidate file recorded');
  });

  await test('regenerate: --meshguide on the pinned directory equals the checked-in table', () => {
    const r = gen('--meshguide', MG, '--check');
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  });

  // ── the schedule and the documentation ───────────────────────────────
  await test('workflow: weekly, read-only, repository-guarded, runs the drift script', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/meshguide-scopes-check.yml'), 'utf8');
    assert.match(wf, /schedule:\n\s+- cron: '\d+ \d+ \* \* \d'/);
    assert.match(wf, /workflow_dispatch:/);
    assert.match(wf, /permissions:\n\s+contents: read/);
    assert.match(wf, /if: github\.event_name == 'workflow_dispatch' \|\| github\.repository == 'dborup\/CoreScope'/);
    assert.match(wf, /node scripts\/meshguide-drift\.mjs/);
    assert.doesNotMatch(wf, /pull_request|push:/, 'never blocks PR CI');
  });

  await test('README documents the drift check and the update steps', () => {
    const readme = fs.readFileSync(path.join(MG, 'README.md'), 'utf8');
    for (const s of ['scripts/meshguide-drift.mjs', '--save', 'node scripts/gen-scope-guide.mjs', 'UPSTREAM', 'sync_areas.py', 'git diff']) assert.ok(readme.includes(s), s);
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
