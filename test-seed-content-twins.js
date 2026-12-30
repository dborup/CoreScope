'use strict';
// #1935: no E2E seed gives two packets the same content. The server merges
// such packets at start ([hash-migrate]), so a suite that counts on them is
// green only if it asks before the merge ends. The check is
// scripts/check-seed-content-twins.js; this file runs it on the real seeds
// and on a seed with twins made here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { contentHash, findProblems, run, loadAllow, summarize } = require('./scripts/check-seed-content-twins');

const CLI = path.join(__dirname, 'scripts/check-seed-content-twins.js');

// Where the check cannot run: a note, or with CI set a failure with the reason.
function skippedOrFail(res) {
  if (!res.skipped) return false;
  if (process.env.CI) assert.fail('check could not run, and CI is set: ' + res.skipped);
  console.log('  skipped: ' + res.skipped);
  return true;
}

test('contentHash: the values cmd/server ComputeContentHash gives (golden, taken from the Go function)', () => {
  const golden = {
    '1100e1030101': 'cc32b14fa4fdce4c', // flood ADVERT, no hops
    '0100': '6e340b9cffb37a98', // REQ, empty payload
    '01000001': 'cf7605ed1bc735f6',
    '1500f1036001': '59efda2cf71f4a47', // GRP_TXT
    '2500aabb': 'edf0b376525edd3e', // TRACE: the path byte is part of the hash
    '2501ff': '9a11b8500d230ff1',
    '01': '01', // too short to parse: the raw hex stands in
    'zzzzzzzzzzzzzzzzzz': 'zzzzzzzzzzzzzzzz', // not hex: its first 16 characters
    '1300000000e1030101': '1300000000e10301', // transport route, the path byte claims more than is there
    '10aabbccdd00e1030101': 'cc32b14fa4fdce4c', // transport flood (route 0): the same advert as the flood one
    '13aabbccdd00e1030101': 'cc32b14fa4fdce4c', // transport direct (route 3)
    '10aabbccdd41aabbe1030101': 'cc32b14fa4fdce4c', // transport flood with a 2-byte hop
    '1141aabbe1030101': 'cc32b14fa4fdce4c', // path hash size 2, one hop
    '1142aabbccdde1030101': 'cc32b14fa4fdce4c', // path hash size 2, two hops
    '1181aabbcce1030101': 'cc32b14fa4fdce4c', // path hash size 3, one hop
    '1182aabbccddeeffe1030101': 'cc32b14fa4fdce4c', // path hash size 3, two hops
    '11c1aabbccddf1030101': '1ad8e96f32352fe3', // path hash size 4: the payload starts after 4 bytes
    '2541aabbcc': '3edac98c7e104952', // TRACE with path hash size 2
    '2581aabbccdd': '2d82ff656691f246', // TRACE with path hash size 3
  };
  for (const [raw, hash] of Object.entries(golden)) assert.equal(contentHash(raw), hash, raw);
  const advert = contentHash('1100e1030101');
  assert.equal(contentHash('1200e1030101'), advert, 'the route type is not content');
  assert.equal(contentHash('1102aabbe1030101'), advert, 'the path bytes are not content');
  assert.equal(contentHash('131122334400e1030101'), advert, 'a transport route\'s codes are not content');
  assert.notEqual(contentHash('1100e1030102'), advert);
});

test('findProblems: twins and stale hashes are found, only for packets a seed added', () => {
  const rows = [
    { source: 'fixture', id: 1, rawHex: '1100e1030001', hash: contentHash('1100e1030001') },
    { source: 's.sql', id: 2, rawHex: '1100e1030001', hash: 'made-up', added: true }, // twin of the fixture's
    { source: 's.sql', id: 3, rawHex: '1100e1030002', hash: contentHash('1100e1030002'), added: true },
    { source: 's.sql', id: 4, rawHex: '1100e1030003', hash: contentHash('1100e1030003'), added: true },
    { source: 't.sql', id: 5, rawHex: '1100e1030003', hash: contentHash('1100e1030003'), added: true }, // twin across seeds
  ];
  const p = findProblems(rows).map((x) => x.kind + ':' + x.row.id).sort();
  assert.deepEqual(p, ['stale-hash:2', 'twin:2', 'twin:4', 'twin:5']);
});

test('allow list: every entry has a seed, a kind and a reason', () => {
  const allow = loadAllow(path.join(__dirname, 'scripts/check-seed-content-twins.allow.json'));
  for (const a of allow) assert.ok(a.seed && a.kind && a.reason, JSON.stringify(a));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'allow1935-'));
  try {
    const f = path.join(tmp, 'a.json');
    fs.writeFileSync(f, JSON.stringify({ allow: [{ seed: 'x.sql', kind: 'twin' }] }));
    assert.throws(() => loadAllow(f), /needs seed and reason/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// The seeds are applied to a migrated copy of the fixture: needs the sqlite3
// CLI and a migrate binary (CORESCOPE_MIGRATE_BIN, or go to build one).
test('no seed in test-fixtures gives a packet the content of another', () => {
  const res = run();
  if (skippedOrFail(res)) return;
  assert.deepEqual(summarize(res.problems), [], 'twin packets in the seeds: give each its own payload bytes, or allow it with a reason in scripts/check-seed-content-twins.allow.json');
  assert.deepEqual(res.unappliable.map((u) => u.row.source + ': ' + u.stderr), [], 'a seed whose SQL fails: fix it, or allow it as "unappliable" with a reason');
  assert.deepEqual(res.staleAllow, [], 'an allow entry that matches nothing');
});

test('a seed whose packets share content turns the check red', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twins1935-'));
  try {
    const sql = "INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES\n" +
      [1, 2, 3].map((n) => `  ('1100e1030000', 'twin${n}', strftime('%Y-%m-%dT%H:%M:%SZ','now'), 1, 4)`).join(',\n') + ';\n';
    fs.writeFileSync(path.join(tmp, 'seed-9999-twins.sql'), sql);
    const empty = path.join(tmp, 'allow.json');
    fs.writeFileSync(empty, '{"allow":[]}');
    const res = run({ seedDir: tmp, allowFile: empty });
    if (skippedOrFail(res)) return;
    assert.equal(res.problems.length, 3);
    assert.ok(res.problems.every((p) => p.kind === 'twin' && p.group.length === 3));
    // the same seed with a reason is allowed, and an entry that matches nothing is reported
    const allow = path.join(tmp, 'allow2.json');
    fs.writeFileSync(allow, JSON.stringify({ allow: [{ seed: 'seed-9999-twins.sql', kind: 'twin', reason: 'on purpose' }, { seed: 'gone.sql', kind: 'twin', reason: 'x' }] }));
    const ok = run({ seedDir: tmp, allowFile: allow });
    assert.equal(ok.problems.length, 0);
    assert.equal(ok.allowed.length, 3);
    assert.deepEqual(ok.staleAllow.map((a) => a.seed), ['gone.sql']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a red run names every seed with twins, with a count per seed', () => {
  const mk = (source, id) => ({ kind: 'twin', row: { source, id }, group: [] });
  const problems = [mk('b.sql', 1), mk('a.sql', 2), mk('b.sql', 3), mk('c.sql', 4), { kind: 'stale-hash', row: { source: 'z.sql', id: 5 } }];
  for (let i = 0; i < 30; i++) problems.push(mk('d.sql', 100 + i)); // more than a line cap would show
  assert.deepEqual(summarize(problems), ['a.sql: 1 packet(s) with twins', 'b.sql: 2 packet(s) with twins', 'c.sql: 1 packet(s) with twins', 'd.sql: 30 packet(s) with twins']);
});

test('a seed whose SQL fails is a failure, unless allowed as "unappliable" with a reason', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unappliable1935-'));
  try {
    fs.writeFileSync(path.join(tmp, 'seed-9998-broken.sql'),
      "INSERT INTO transmissions (raw_hex, no_such_column) VALUES ('1100e1030077', 1);\n");
    const none = path.join(tmp, 'none.json');
    fs.writeFileSync(none, '{"allow":[]}');
    const res = run({ seedDir: tmp, allowFile: none });
    if (skippedOrFail(res)) return;
    assert.deepEqual(res.unappliable.map((u) => u.row.source), ['seed-9998-broken.sql']);
    const allow = path.join(tmp, 'allow.json');
    fs.writeFileSync(allow, JSON.stringify({ allow: [
      { seed: 'seed-9998-broken.sql', kind: 'unappliable', reason: 'its suite uses another schema' },
      { seed: 'gone.sql', kind: 'unappliable', reason: 'x' }] }));
    const ok = run({ seedDir: tmp, allowFile: allow });
    assert.deepEqual(ok.unappliable, []);
    assert.deepEqual(ok.staleAllow.map((a) => a.seed), ['gone.sql']); // a stale entry is reported, as for twins
    // a twin allow entry does not excuse a seed that fails
    const wrongKind = path.join(tmp, 'wrong.json');
    fs.writeFileSync(wrongKind, JSON.stringify({ allow: [{ seed: 'seed-9998-broken.sql', kind: 'twin', reason: 'x' }] }));
    assert.equal(run({ seedDir: tmp, allowFile: wrongKind }).unappliable.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the real allow file: seed-315 is allowed as unappliable, with a reason', () => {
  const allow = loadAllow(path.join(__dirname, 'scripts/check-seed-content-twins.allow.json'));
  const a = allow.find((x) => x.seed === 'seed-315-estimated-positions.sql');
  assert.ok(a && a.kind === 'unappliable' && a.reason.length > 20);
});

// Forced skip: an empty PATH has no sqlite3. Without CI a note and exit 0; with CI exit 1 and the reason.
test('the check cannot run: a note without CI, a failure with CI', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'nopath1935-'));
  try {
    const env = (ci) => { const e = { PATH: empty }; if (ci) e.CI = 'true'; return e; };
    const quiet = spawnSync(process.execPath, [CLI], { env: env(false), encoding: 'utf8' });
    assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
    assert.match(quiet.stdout, /skipped, no sqlite3 CLI/);
    const ci = spawnSync(process.execPath, [CLI], { env: env(true), encoding: 'utf8' });
    assert.equal(ci.status, 1, ci.stdout + ci.stderr);
    assert.match(ci.stderr, /FAILED.*CI is set.*no sqlite3 CLI/);
    // the migrate binary missing: sqlite3 found, go not, no CORESCOPE_MIGRATE_BIN
    const sqlite = (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, 'sqlite3')).find((f) => fs.existsSync(f));
    if (sqlite) {
      fs.symlinkSync(sqlite, path.join(empty, 'sqlite3'));
      const noGo = spawnSync(process.execPath, [CLI], { env: env(true), encoding: 'utf8' });
      assert.equal(noGo.status, 1, noGo.stdout + noGo.stderr);
      assert.match(noGo.stderr, /no migrate binary/);
      const noGoQuiet = spawnSync(process.execPath, [CLI], { env: env(false), encoding: 'utf8' });
      assert.equal(noGoQuiet.status, 0);
      assert.match(noGoQuiet.stdout, /skipped, no migrate binary/);
    }
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});
