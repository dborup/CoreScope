#!/usr/bin/env node
// meshguide-drift.mjs — #1035 M4: compare the pinned, vendored meshguide.dk
// scope files with upstream and with the live site, and print what differs.
//
//   node scripts/meshguide-drift.mjs                  upstream main + live site
//   node scripts/meshguide-drift.mjs --ref <commit>   another upstream ref
//   node scripts/meshguide-drift.mjs --save DIR       also write the upstream files to DIR
//   node scripts/meshguide-drift.mjs --no-live        skip the live site
//
// Two comparisons (owner decision 10 on #1035 keeps both meshguide copies):
//   pinned → upstream   internal/scopeguide/meshguide (the scope check's
//                       copy, pinned in scripts/gen-scope-guide.mjs) against
//                       github.com/twinoak/meshguide.dk at --ref (resolved
//                       to a commit first, so every file comes from one commit).
//   pinned → live       regions.json against <live base>/regions.json, which
//                       ops/meshguide-sync/sync_areas.py syncs config areas
//                       from. Only regions.json: cities.json is not pinned and
//                       the postnumre are not on the live path sync_areas reads.
//
// Reported: files added/removed/changed; region scopes added/removed/changed
// (name or polygon); postnumre added/removed/changed (moved to another file,
// or polygon); a changed lib/scopes.js is flagged for a code review. Fetched
// files are only hashed and parsed as JSON, never executed.
//
// Exit: 0 no difference, 1 a difference (the report says what), 2 an error
// (a fetch failed, a pinned file no longer matches its hash). Nothing is
// ever updated: the pin moves only through the reviewed steps in
// internal/scopeguide/meshguide/README.md.
//
// --upstream-dir / --live-dir / --pinned compare local directories instead
// (tests and reviews); --github-api / --upstream-raw / --live-base point the
// fetches elsewhere (tests).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { UPSTREAM, VENDORED } from './gen-scope-guide.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PINNED_DIR = path.join(ROOT, 'internal/scopeguide/meshguide');
const TABLE = path.join(ROOT, 'internal/scopeguide/scopeguide-table.json');

// The base ops/meshguide-sync/sync_areas.py reads (its DEFAULT_BASE).
export const LIVE_BASE = 'https://meshguide.dk';
const GITHUB_API = 'https://api.github.com';
const UPSTREAM_RAW = 'https://raw.githubusercontent.com/twinoak/meshguide.dk';
const USER_AGENT = 'CoreScope-meshguide-drift (+https://github.com/dborup/CoreScope)';
const MAX_BYTES = 16 << 20;
const INDEX = 'postnumre/index.json';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// pin is the pinned commit and file list, as the generator records them.
export function pin() {
  return { repo: UPSTREAM.repo, commit: UPSTREAM.commit, files: [...VENDORED] };
}

// postnummerFiles lists the postnumre/*.json files an index.json names.
function postnummerFiles(indexBuf) {
  const idx = JSON.parse(indexBuf.toString('utf8'));
  if (!idx || !Array.isArray(idx.files)) throw new Error(`${INDEX}: no "files" list`);
  return idx.files.map((f) => {
    if (!f || typeof f.file !== 'string' || !/^[A-Za-z0-9_-]+\.json$/.test(f.file)) throw new Error(`${INDEX}: bad file entry ${JSON.stringify(f)}`);
    return 'postnumre/' + f.file;
  });
}

// loadDir reads a meshguide directory: the vendored files plus every
// postnumre file its index.json names. A missing file is null.
export function loadDir(dir) {
  const snap = {};
  const read = (f) => { const p = path.join(dir, f); snap[f] = fs.existsSync(p) ? fs.readFileSync(p) : null; };
  for (const f of VENDORED) read(f);
  if (snap[INDEX]) for (const f of postnummerFiles(snap[INDEX])) if (!(f in snap)) read(f);
  return snap;
}

function parseObject(snap, f) {
  if (!snap[f]) return {};
  const v = JSON.parse(snap[f].toString('utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${f}: not a JSON object`);
  return v;
}
const geomKey = (v) => JSON.stringify(v && v.geometry);
const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// diffKeyed compares two key → entry maps; changes(a, b) lists what changed.
function diffKeyed(a, b, added, removed, changes) {
  const out = { added: [], removed: [], changed: [] };
  for (const k of Object.keys(b)) if (!(k in a)) out.added.push(added(k, b[k]));
  for (const k of Object.keys(a)) if (!(k in b)) out.removed.push(removed(k, a[k]));
  for (const k of Object.keys(a)) {
    if (!(k in b)) continue;
    const what = changes(a[k], b[k]);
    if (what.length) out.changed.push({ key: k, what });
  }
  for (const l of Object.values(out)) l.sort(byKey);
  return out;
}

// postnumre maps every postnummer key to {file, entry}; the first file
// wins, as in meshguide's buildDataset.
function postnumre(snap) {
  const out = {};
  if (!snap[INDEX]) return out;
  for (const f of postnummerFiles(snap[INDEX])) {
    for (const [k, v] of Object.entries(parseObject(snap, f))) if (!(k in out)) out[k] = { file: f, v };
  }
  return out;
}

// compare reports how snapshot b differs from snapshot a. only limits it
// to some files (the live site has regions.json only).
export function compare(a, b, only = null) {
  const files = { added: [], removed: [], changed: [] };
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => !only || only.includes(f)).sort();
  for (const f of names) {
    const x = a[f] || null, y = b[f] || null;
    if (!x && y) files.added.push(f);
    else if (x && !y) files.removed.push(f);
    else if (x && y && !x.equals(y)) files.changed.push(f);
  }
  const want = (f) => !only || only.includes(f);
  const scopes = want('regions.json')
    ? diffKeyed(parseObject(a, 'regions.json'), parseObject(b, 'regions.json'),
      (k, v) => ({ key: k, name: v && v.name }), (k, v) => ({ key: k, name: v && v.name }),
      (x, y) => {
        const what = [];
        if ((x && x.name) !== (y && y.name)) what.push(`name ${JSON.stringify(x && x.name)} → ${JSON.stringify(y && y.name)}`);
        if (geomKey(x) !== geomKey(y)) what.push('polygon');
        return what;
      })
    : { added: [], removed: [], changed: [] };
  const post = want(INDEX)
    ? diffKeyed(postnumre(a), postnumre(b),
      (k, v) => ({ key: k, file: v.file }), (k, v) => ({ key: k, file: v.file }),
      (x, y) => {
        const what = [];
        if (x.file !== y.file) what.push(`moved ${x.file} → ${y.file}`);
        if (geomKey(x.v) !== geomKey(y.v)) what.push('polygon');
        return what;
      })
    : { added: [], removed: [], changed: [] };
  return { files, scopes, postnumre: post, engineChanged: files.changed.includes('lib/scopes.js') || files.removed.includes('lib/scopes.js') };
}

// countDifferences counts the files that differ: every scope or postnummer
// change is inside one of them.
export function countDifferences(d) {
  return d.files.added.length + d.files.removed.length + d.files.changed.length;
}

// formatSection renders one comparison as indented text.
export function formatSection(title, d) {
  const n = countDifferences(d);
  const lines = [n ? `${title}: ${n} difference${n === 1 ? '' : 's'}` : title, n ? '' : '  identical'].filter((l, i) => i === 0 || l);
  if (!n) return lines.join('\n');
  const list = (head, items) => { if (items.length) lines.push(`  ${head}:`, ...items); };
  list('files', [
    ...d.files.added.map((f) => `    + ${f}`),
    ...d.files.removed.map((f) => `    - ${f}`),
    ...d.files.changed.map((f) => `    ~ ${f}`),
  ]);
  list('region scopes', [
    ...d.scopes.added.map((s) => `    + ${s.key}  ${JSON.stringify(s.name)}`),
    ...d.scopes.removed.map((s) => `    - ${s.key}  ${JSON.stringify(s.name)}`),
    ...d.scopes.changed.map((s) => `    ~ ${s.key}  ${s.what.join(', ')}`),
  ]);
  list('postnumre', [
    ...d.postnumre.added.map((p) => `    + ${p.key}  (${p.file})`),
    ...d.postnumre.removed.map((p) => `    - ${p.key}  (${p.file})`),
    ...d.postnumre.changed.map((p) => `    ~ ${p.key}  ${p.what.join(', ')}`),
  ]);
  if (d.engineChanged) lines.push('  engine: lib/scopes.js changed — read its code diff before moving the pin');
  return lines.join('\n');
}

// verifyPinned checks the pinned files against the hashes the checked-in
// table records, so a hand-edited pin is an error rather than "drift".
function verifyPinned(snap, tablePath) {
  const recorded = JSON.parse(fs.readFileSync(tablePath, 'utf8')).upstream;
  if (recorded.commit !== UPSTREAM.commit) throw new Error(`the table records commit ${recorded.commit}, the generator ${UPSTREAM.commit}: regenerate the table`);
  for (const f of VENDORED) {
    const have = snap[f] ? sha256(snap[f]) : 'missing';
    if (have !== recorded.files[f]) throw new Error(`pinned ${f} does not match the sha256 the table records (${have} vs ${recorded.files[f]})`);
  }
}

async function get(url, { allow404 = false } = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new Error(`fetching ${url} failed: ${e.cause ? e.cause.message || e.cause : e.message}`);
  }
  if (res.status === 404 && allow404) return null;
  if (!res.ok) throw new Error(`fetching ${url} failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error(`fetching ${url}: ${buf.length} bytes, more than ${MAX_BYTES}`);
  return buf;
}

// resolveRef asks the GitHub API which commit a ref names.
async function resolveRef(api, ref) {
  const buf = await get(`${api}/repos/twinoak/meshguide.dk/commits/${encodeURIComponent(ref)}`, { allow404: true });
  const sha = buf && JSON.parse(buf.toString('utf8')).sha;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`upstream ref ${JSON.stringify(ref)} did not resolve to a commit`);
  return sha;
}

// fetchUpstream fetches the vendored files (and every postnumre file the
// upstream index names) at one commit. A 404 is a removed file.
async function fetchUpstream(raw, sha) {
  const snap = {};
  for (const f of VENDORED) snap[f] = await get(`${raw}/${sha}/${f}`, { allow404: true });
  if (snap[INDEX]) for (const f of postnummerFiles(snap[INDEX])) if (!(f in snap)) snap[f] = await get(`${raw}/${sha}/${f}`, { allow404: true });
  return snap;
}

function saveSnapshot(snap, dir) {
  for (const [f, buf] of Object.entries(snap)) {
    if (!buf) continue;
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buf);
  }
}

function parseArgs(argv) {
  const o = { ref: 'main', pinned: PINNED_DIR, live: true, githubApi: GITHUB_API, upstreamRaw: UPSTREAM_RAW, liveBase: LIVE_BASE };
  const val = (i) => { if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-live') o.live = false;
    else if (a === '--ref') o.ref = val(i++);
    else if (a === '--save') o.save = path.resolve(val(i++));
    else if (a === '--pinned') o.pinned = path.resolve(val(i++));
    else if (a === '--upstream-dir') o.upstreamDir = path.resolve(val(i++));
    else if (a === '--live-dir') o.liveDir = path.resolve(val(i++));
    else if (a === '--github-api') o.githubApi = val(i++).replace(/\/+$/, '');
    else if (a === '--upstream-raw') o.upstreamRaw = val(i++).replace(/\/+$/, '');
    else if (a === '--live-base') o.liveBase = val(i++).replace(/\/+$/, '');
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

export async function main(argv) {
  const o = parseArgs(argv);
  const pinned = loadDir(o.pinned);
  verifyPinned(pinned, TABLE);

  let upstream, upstreamLabel;
  if (o.upstreamDir) {
    upstream = loadDir(o.upstreamDir);
    upstreamLabel = o.upstreamDir;
  } else {
    const sha = await resolveRef(o.githubApi, o.ref);
    upstream = await fetchUpstream(o.upstreamRaw, sha);
    upstreamLabel = `${UPSTREAM.repo} @ ${o.ref} (${sha.slice(0, 12)})`;
    upstream.__sha = sha;
  }
  const upstreamSha = upstream.__sha;
  delete upstream.__sha;

  let live = null, liveLabel = null;
  if (o.live) {
    if (o.liveDir) {
      const p = path.join(o.liveDir, 'regions.json');
      live = { 'regions.json': fs.existsSync(p) ? fs.readFileSync(p) : null };
      liveLabel = o.liveDir;
    } else {
      live = { 'regions.json': await get(`${o.liveBase}/regions.json`, { allow404: true }) };
      liveLabel = `${o.liveBase}/regions.json`;
    }
  }

  const up = compare(pinned, upstream);
  const lv = live && compare(pinned, live, ['regions.json']);
  const out = [
    'meshguide drift check (#1035)',
    `  pinned:   ${UPSTREAM.commit.slice(0, 12)} (${path.relative(ROOT, o.pinned) || '.'})`,
    `  upstream: ${upstreamLabel}`,
  ];
  if (live) out.push(`  live:     ${liveLabel} (what ops/meshguide-sync/sync_areas.py syncs areas from)`);
  out.push('', formatSection('pinned → upstream', up));
  if (lv) out.push('', formatSection('pinned → live (regions.json only)', lv));

  if (o.save) {
    saveSnapshot(upstream, o.save);
    out.push('', `upstream files written to ${o.save}`);
  }
  const drift = countDifferences(up) + (lv ? countDifferences(lv) : 0);
  if (countDifferences(up)) {
    out.push('', 'To update the pin, follow "Updating the pin" in internal/scopeguide/meshguide/README.md' +
      (upstreamSha ? ` (upstream commit ${upstreamSha}).` : '.'));
  } else if (drift) {
    out.push('', 'The live site differs while upstream matches the pin: meshguide.dk serves data its repository',
      'does not have yet, so there is nothing to vendor. sync_areas.py follows the live site.');
  }
  if (drift) out.push('Nothing was changed.');
  console.log(out.join('\n'));
  return drift ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`meshguide-drift: ${e.message}`); process.exit(2); });
}
