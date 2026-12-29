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
const { test } = require('node:test');
const { contentHash, findProblems, run, loadAllow } = require('./scripts/check-seed-content-twins');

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
  if (res.skipped) { console.log('  skipped: ' + res.skipped); return; }
  const lines = res.problems.map((p) => `${p.row.source} tx ${p.row.id} (${p.row.rawHex.slice(0, 16)}) shares content with ${p.group.length - 1} other packet(s)`);
  assert.deepEqual(lines.slice(0, 10), [], 'twin packets in the seeds: give each its own payload bytes, or allow it with a reason in scripts/check-seed-content-twins.allow.json');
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
    if (res.skipped) { console.log('  skipped: ' + res.skipped); return; }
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
