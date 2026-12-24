'use strict';
// #1614: the E2E fixture's age. tools/age-fixture.sh moves a prepared
// fixture's times back N minutes; scripts/e2e-fixture-age-audit.js finds the
// suites that ask for a time window or a replay; CI prepares the fixture
// with scripts/prepare-e2e-fixture.sh, the script the audit uses too.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { findSuspects, parseArgs, buildTree } = require('./scripts/e2e-fixture-age-audit');

const hasSqlite = spawnSync('sqlite3', ['-cmd', '.timeout 5000', '-version']).status === 0;
function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function sql(db, q) {
  const r = spawnSync('sqlite3', ['-cmd', '.timeout 5000', db, q], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('age-fixture.sh moves every kind of stored time back, and nothing else', { skip: !hasSqlite && 'no sqlite3' }, (t) => {
  const db = path.join(tmp(t, 'age1614-'), 'f.db');
  sql(db, `
    CREATE TABLE nodes(public_key TEXT, last_seen TEXT, first_seen TEXT, advert_count INTEGER, day TEXT);
    INSERT INTO nodes VALUES ('k', '2026-12-24T05:00:00Z', '2026-03-17T21:47:58.081Z', 1700000000, '2026-12-24');
    CREATE TABLE transmissions(id INTEGER, created_at TEXT, last_seen INTEGER, route_mask INTEGER);
    INSERT INTO transmissions VALUES (1700000000, '2026-12-24 05:00:00', 0, 1700000000);
    CREATE TABLE observations(id INTEGER, timestamp INTEGER, snr REAL);
    INSERT INTO observations VALUES (1, 1798088400, 5.5);
    CREATE TABLE gateway_log(id TEXT, created_at INTEGER, airtime_ms INTEGER);
    INSERT INTO gateway_log VALUES ('2026-12-24T05:00:00Z-ish', 1798088400000, 1798088400000);
    CREATE TABLE empty_one(at INTEGER);
  `);
  const r = spawnSync('bash', ['tools/age-fixture.sh', db, '150'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sql(db, 'SELECT last_seen, first_seen, advert_count, day FROM nodes'),
    '2026-12-24T02:30:00Z|2026-03-17T19:17:58.081Z|1700000000|2026-12-24', 'ISO with and without ms moved; counts and day keys kept');
  assert.equal(sql(db, 'SELECT id, created_at, last_seen, route_mask FROM transmissions'),
    '1700000000|2026-12-24 02:30:00|0|1700000000', 'space-separated time moved; ids, 0 and non-time integers kept');
  assert.equal(sql(db, 'SELECT timestamp, snr FROM observations'), String(1798088400 - 9000) + '|5.5', 'Unix seconds moved');
  assert.equal(sql(db, 'SELECT id, created_at, airtime_ms FROM gateway_log'),
    '2026-12-24T05:00:00Z-ish|' + (1798088400000 - 9000000) + '|1798088400000', 'Unix ms in *_at moved; a text that only starts like a time and other integer columns kept');
});

test('age-fixture.sh refuses a bad age or a missing DB', (t) => {
  const dir = tmp(t, 'age1614b-');
  assert.equal(spawnSync('bash', ['tools/age-fixture.sh', path.join(dir, 'f.db'), '-5']).status, 2);
  assert.equal(spawnSync('bash', ['tools/age-fixture.sh', path.join(dir, 'missing.db'), '5']).status, 1);
});

test('findSuspects: suites asking for a time window or a replay, exclusions left out', () => {
  const src = {
    'a-e2e.js': "page.goto(BASE + '/#/packets?timeWindow=180');",
    'b-e2e.js': "await page.click('#vcrRewindBtn'); // Rewind",
    'c-e2e.js': "fetch('/api/analytics/propagation?hours=1')",
    'd-e2e.js': "route(/\\/api\\/packets\\?.*since=/)",
    'e-e2e.js': "page.goto(BASE + '/#/live');",
    'f-e2e.js': "page.goto(BASE + '/#/nodes');",
    'x-e2e.js': "'#/packets?timeWindow=0'",
  };
  const manifest = { exclusions: [{ file: 'x-e2e.js' }], suites: Object.keys(src).map((file) => ({ file })) };
  const read = (f) => src[f];
  assert.deepEqual(findSuspects(manifest, read).map((s) => s.file), ['a-e2e.js', 'b-e2e.js', 'c-e2e.js', 'd-e2e.js']);
  assert.deepEqual(findSuspects(manifest, read, { wide: true }).map((s) => s.file), ['a-e2e.js', 'b-e2e.js', 'c-e2e.js', 'd-e2e.js', 'e-e2e.js']);
  assert.deepEqual(findSuspects(manifest, read)[0].matches, [{ line: 1, pattern: 'timeWindow=', text: src['a-e2e.js'] }]);
});

test('findSuspects on the real manifest finds the #880 Live follow suite', () => {
  const root = __dirname;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts/e2e-shards.json'), 'utf8'));
  const files = findSuspects(manifest, (f) => fs.readFileSync(path.join(root, f), 'utf8')).map((s) => s.file);
  assert.ok(files.includes('test-issue-880-live-follow-e2e.js'), files.join(','));
});

test('parseArgs: defaults, ages and refusals', () => {
  const o = parseArgs(['--run']);
  assert.deepEqual([o.mode, o.ages, o.parallel, o.portBase], ['run', [0, 60, 150], 3, 17400]);
  assert.deepEqual(parseArgs(['--run', '--ages', '0,45', '--suites', 'a.js,b.js']).ages, [0, 45]);
  assert.throws(() => parseArgs([]), /--list or --run/);
  assert.throws(() => parseArgs(['--run', '--ages', '1h']), /whole minutes/);
  assert.throws(() => parseArgs(['--run', '--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['--run', '--ages']), /needs a value/);
});

test('buildTree: links to the checkout, its own fixture copy and binaries', (t) => {
  const base = tmp(t, 'tree1614-');
  const root = path.join(base, 'root');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(path.join(root, 'test-fixtures'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, 'test-a-e2e.js'), 'x');
  fs.writeFileSync(path.join(root, 'corescope-server'), 'stale');
  fs.writeFileSync(path.join(root, 'test-fixtures', 'e2e-fixture.db'), 'committed');
  fs.writeFileSync(path.join(root, 'test-fixtures', 'seed.sql'), 's');
  fs.writeFileSync(path.join(bin, 'corescope-server'), 'fresh');
  const tree = path.join(base, 'tree');
  const db = path.join(tree, 'test-fixtures', 'e2e-fixture.db');
  buildTree(root, tree, db, bin);
  assert.equal(fs.readlinkSync(path.join(tree, 'test-a-e2e.js')), path.join(root, 'test-a-e2e.js'));
  assert.equal(fs.readlinkSync(path.join(tree, 'test-fixtures', 'seed.sql')), path.join(root, 'test-fixtures', 'seed.sql'));
  assert.ok(!fs.lstatSync(db).isSymbolicLink(), 'the fixture is a copy, never a link to the checkout');
  assert.equal(fs.readFileSync(db, 'utf8'), 'committed');
  assert.equal(fs.readFileSync(path.join(tree, 'corescope-server'), 'utf8'), 'fresh', 'binaries from --bin-dir');
  assert.ok(fs.lstatSync(path.join(tree, 'node_modules')).isSymbolicLink());
});

test('CI prepares the fixture with scripts/prepare-e2e-fixture.sh, not with steps of its own', () => {
  const wf = fs.readFileSync(path.join(__dirname, '.github/workflows/deploy.yml'), 'utf8');
  assert.match(wf, /bash scripts\/prepare-e2e-fixture\.sh test-fixtures\/e2e-fixture\.db\n/);
  assert.doesNotMatch(wf, /freshen-fixture\.sh|sqlite3 test-fixtures\/e2e-fixture\.db/,
    'a seed or freshen step in the workflow would leave the age audit preparing a different fixture');
  const prep = fs.readFileSync(path.join(__dirname, 'scripts/prepare-e2e-fixture.sh'), 'utf8');
  for (const seed of prep.match(/seed-[\w-]+/g)) {
    assert.ok(fs.existsSync(path.join(__dirname, 'test-fixtures', seed + '.sql')), seed + '.sql exists');
  }
});
