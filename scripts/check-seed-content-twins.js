#!/usr/bin/env node
'use strict';
// check-seed-content-twins.js — packets that share content in the E2E seeds (#1935).
//
// At start the server recomputes every transmission's content hash
// (ComputeContentHash, cmd/server/decoder.go) and merges packets with the
// same content ([hash-migrate] … merged N duplicates). A seed that gives
// many packets the same raw_hex (and a made-up hash) therefore loses most of
// them a moment after the server starts, and a suite that counts on them is
// green only when it asks before the merge ends.
//
//   node scripts/check-seed-content-twins.js [--table] [--suites]
//
// Applies every test-fixtures/seed-*.sql, one at a time, to its own migrated
// copy of test-fixtures/e2e-fixture.db (as the suites do: migrate, then
// sqlite3), and lists every packet the seed adds that
//   - shares its content hash with another packet (the fixture's, the same
//     seed's or another seed's);
//   - (listed only) is stored under a hash that is not the one the server
//     computes: the server rehashes it at start, which is harmless unless
//     the new hash is a twin's.
// --suites also scans the suites that insert transmissions themselves
// (test-*e2e*.js with raw_hex), by reading: a static list, no run.
// An intended twin is allowed in scripts/check-seed-content-twins.allow.json
// with kind "twin" and a reason; a seed whose SQL fails when applied to the
// migrated fixture is a failure too, unless the file has kind "unappliable"
// and a reason for it (a suite that applies the seed to its own schema). An
// entry that matches nothing is reported. Exit 1 if anything else is found.
// If the sqlite3 CLI or a migrate binary (CORESCOPE_MIGRATE_BIN, else built
// from cmd/migrate with go) is missing, the check is skipped with a note and
// exit 0 -- but with CI set in the environment that is a failure (exit 1), so
// CI never passes without having looked.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PAYLOAD_TRACE = 9;
const KINDS = ['twin', 'unappliable'];

// JS port of ComputeContentHash (cmd/server/decoder.go): SHA-256 of the
// payload type byte (plus the path byte and 0 for TRACE) and the payload, the
// first 16 hex chars. A packet that does not parse keeps its first 16 hex chars.
function contentHash(rawHex) {
  const fallback = () => (rawHex.length >= 16 ? rawHex.slice(0, 16) : rawHex);
  if (!/^([0-9a-fA-F]{2})*$/.test(rawHex)) return fallback();
  const buf = Buffer.from(rawHex, 'hex');
  if (buf.length < 2) return fallback();
  const header = buf[0];
  let offset = 1;
  const route = header & 0x03;
  if (route === 0 || route === 3) offset += 4; // transport routes carry two 16-bit codes
  if (offset >= buf.length) return fallback();
  const pathByte = buf[offset++];
  const pathBytes = ((pathByte >> 6) + 1) * (pathByte & 0x3f);
  const start = offset + pathBytes;
  if (start > buf.length) return fallback();
  const type = (header >> 2) & 0x0f;
  const head = type === PAYLOAD_TRACE ? [type, pathByte, 0] : [type];
  const h = crypto.createHash('sha256').update(Buffer.concat([Buffer.from(head), buf.subarray(start)]));
  return h.digest('hex').slice(0, 16);
}

// rows: [{ source, id, rawHex, hash }]. Packets of the seeds (added: true) that
// share content with any other row, or whose stored hash is not the computed.
function findProblems(rows) {
  const byContent = new Map();
  for (const r of rows) {
    r.computed = contentHash(r.rawHex);
    if (!byContent.has(r.computed)) byContent.set(r.computed, []);
    byContent.get(r.computed).push(r);
  }
  const out = [];
  for (const r of rows) {
    if (!r.added) continue;
    const group = byContent.get(r.computed);
    if (group.length > 1) out.push({ kind: 'twin', row: r, group });
    if (r.hash !== r.computed) out.push({ kind: 'stale-hash', row: r }); // information: the server rehashes it
  }
  return out;
}

function sqlite(db, args, input) {
  return spawnSync('sqlite3', ['-cmd', '.timeout 5000', '-separator', '|', db, ...args], { input, encoding: 'utf8', maxBuffer: 1 << 28 });
}

function readPackets(db) {
  const r = sqlite(db, ['SELECT id, COALESCE(raw_hex, \'\'), COALESCE(hash, \'\') FROM transmissions']);
  if (r.status !== 0) throw new Error('sqlite3: ' + r.stderr);
  return r.stdout.split('\n').filter(Boolean).map((l) => { const [id, rawHex, hash] = l.split('|'); return { id: +id, rawHex, hash }; });
}

function migrateBin(tmp) {
  if (process.env.CORESCOPE_MIGRATE_BIN && fs.existsSync(process.env.CORESCOPE_MIGRATE_BIN)) return process.env.CORESCOPE_MIGRATE_BIN;
  if (spawnSync('go', ['version']).status !== 0) return null;
  const bin = path.join(tmp, 'corescope-migrate');
  const b = spawnSync('go', ['build', '-o', bin, '.'], { cwd: path.join(ROOT, 'cmd/migrate'), encoding: 'utf8' });
  return b.status === 0 ? bin : null;
}

// Packets of one seed: applied alone to a migrated copy of the fixture.
function seedRows(seedFile, base, tmp, bin) {
  const db = path.join(tmp, 'seed.db');
  fs.copyFileSync(base, db);
  const m = spawnSync(bin, ['-db', db], { encoding: 'utf8' });
  if (m.status !== 0) throw new Error('migrate: ' + m.stderr);
  const before = readPackets(db);
  const r = sqlite(db, [], fs.readFileSync(seedFile));
  const failed = r.status !== 0 || /error/i.test(r.stderr);
  const known = new Set(before.map((p) => p.id));
  const after = readPackets(db);
  const rows = after.map((p) => ({ source: path.basename(seedFile), id: p.id, rawHex: p.rawHex, hash: p.hash, added: !known.has(p.id) }));
  return { rows, failed, stderr: r.stderr, fixture: before.length };
}

// Suites that insert transmissions themselves: read, not run. Reports the
// files and the literal raw_hex strings they insert that occur more than once.
function suiteScan(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => /^test-.*e2e.*\.js$/.test(n)).sort()) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!/INSERT[^;]*transmissions[^;]*raw_hex|raw_hex[^;]*INSERT[^;]*transmissions/i.test(src)) continue;
    const lits = [...src.matchAll(/['"`]([0-9a-fA-F]{12,})['"`]/g)].map((m) => m[1]).filter((h) => h.length % 2 === 0);
    const seen = new Map();
    for (const h of lits) seen.set(h, (seen.get(h) || 0) + 1);
    out.push({ file: f, literals: lits.length, repeated: [...seen].filter(([, n]) => n > 1).map(([h]) => h) });
  }
  return out;
}

function loadAllow(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const a of j.allow) {
    if (!a.seed || !a.reason) throw new Error('allow entry needs seed and reason: ' + JSON.stringify(a));
    if (!KINDS.includes(a.kind)) throw new Error('allow entry kind must be one of ' + KINDS.join(', ') + ': ' + JSON.stringify(a));
  }
  return j.allow;
}

// The check could not run. Without CI that is a note; with CI it is a failure
// (the reason is the message), so a runner without the tools is not a green run.
function skip(reason) {
  return { skipped: reason, skipFails: !!process.env.CI, problems: [], allowed: [], unappliable: [], staleAllow: [] };
}

function run(opts) {
  const o = Object.assign({ seedDir: path.join(ROOT, 'test-fixtures'), fixture: path.join(ROOT, 'test-fixtures/e2e-fixture.db'),
    allowFile: path.join(__dirname, 'check-seed-content-twins.allow.json') }, opts);
  if (spawnSync('sqlite3', ['-cmd', '.timeout 5000', '-version']).status !== 0) return skip('no sqlite3 CLI');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-twins-'));
  try {
    const bin = migrateBin(tmp);
    if (!bin) return skip('no migrate binary (CORESCOPE_MIGRATE_BIN, or a go that builds cmd/migrate)');
    const allow = loadAllow(o.allowFile);
    const seeds = fs.readdirSync(o.seedDir).filter((n) => /^seed-.*\.sql$/.test(n)).sort();
    const all = [];
    const unappliable = [];
    let fixtureRows = [];
    for (const s of seeds) {
      const r = seedRows(path.join(o.seedDir, s), o.fixture, tmp, bin);
      if (r.failed) unappliable.push({ row: { source: s }, kind: 'unappliable', stderr: r.stderr.split('\n')[0] });
      if (!fixtureRows.length) fixtureRows = r.rows.filter((p) => !p.added).map((p) => Object.assign({}, p, { source: 'fixture' }));
      for (const p of r.rows) if (p.added) all.push(p);
    }
    // every seed's packets against the fixture and each other (twins across seeds
    // matter when a suite applies two seeds in turn).
    const found = findProblems(fixtureRows.concat(all));
    // A stored hash that is not the computed one only costs a rehash at start; it is
    // a problem when the new hash collides, which is the twin case. Listed, not failed.
    const problems = found.filter((p) => p.kind === 'twin');
    const staleHash = found.filter((p) => p.kind === 'stale-hash');
    const allowed = [];
    const real = [];
    for (const p of problems) {
      const a = allow.find((x) => x.seed === p.row.source && x.kind === p.kind);
      (a ? allowed : real).push(a ? Object.assign({ reason: a.reason }, p) : p);
    }
    const failedSeeds = [];
    for (const u of unappliable) {
      const a = allow.find((x) => x.seed === u.row.source && x.kind === 'unappliable');
      if (a) allowed.push(Object.assign({ reason: a.reason }, u)); else failedSeeds.push(u);
    }
    const usedAllow = new Set(allowed.map((p) => p.row.source + '|' + p.kind));
    const staleAllow = allow.filter((a) => !usedAllow.has(a.seed + '|' + a.kind));
    return { seeds: seeds.length, added: all.length, problems: real, allowed, staleAllow, unappliable: failedSeeds, staleHash };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function table(problems) {
  const by = new Map();
  for (const p of problems) {
    const k = p.row.source + '|' + p.kind;
    if (!by.has(k)) by.set(k, { seed: p.row.source, kind: p.kind, n: 0, groups: new Set(), reason: p.reason });
    const e = by.get(k);
    e.n++;
    if (p.group) e.groups.add(p.row.computed);
  }
  return [...by.values()].map((e) => `| ${e.seed} | ${e.kind} | ${e.n} | ${e.kind === 'twin' ? e.groups.size : '-'} |${e.reason ? ' ' + e.reason : ''}`);
}

// One line per seed with twins, with the number of its packets that have one:
// a red run names every such seed, not only the first few packets.
function summarize(problems) {
  const by = new Map();
  for (const p of problems) {
    if (p.kind !== 'twin') continue;
    by.set(p.row.source, (by.get(p.row.source) || 0) + 1);
  }
  return [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([seed, n]) => `${seed}: ${n} packet(s) with twins`);
}

module.exports = { contentHash, findProblems, suiteScan, run, loadAllow, summarize };

if (require.main === module) {
  const res = run();
  if (res.skipped) {
    if (res.skipFails) { console.error('check-seed-content-twins: FAILED, could not run (CI is set): ' + res.skipped); process.exit(1); }
    console.log('check-seed-content-twins: skipped, ' + res.skipped); process.exit(0);
  }
  console.log(`${res.seeds} seeds, ${res.added} packets added`);
  if (process.argv.includes('--table')) {
    console.log('| seed | problem | packets | content groups | reason |\n|---|---|---|---|---|');
    console.log(table(res.problems.concat(res.allowed, res.staleHash)).join('\n'));
  }
  if (process.argv.includes('--suites')) for (const s of suiteScan(ROOT)) console.log(`suite ${s.file}: ${s.literals} hex literals, repeated: ${s.repeated.join(',') || 'none'}`);
  for (const u of res.unappliable) console.log(`seed not applied cleanly alone: ${u.row.source}: ${u.stderr} (fix it, or allow it as kind "unappliable" with a reason)`);
  for (const l of summarize(res.problems)) console.log('seed with twins, ' + l);
  for (const a of res.staleAllow) console.log(`allow entry not used any more: ${a.seed} ${a.kind}`);
  for (const p of res.problems) {
    console.log(`${p.kind}: ${p.row.source} tx ${p.row.id} raw_hex ${p.row.rawHex.slice(0, 24)} stored ${p.row.hash} computed ${p.row.computed}` +
      (p.group ? ` shared with ${p.group.length - 1} other(s)` : ''));
  }
  process.exit(res.problems.length || res.unappliable.length || res.staleAllow.length ? 1 : 0);
}
