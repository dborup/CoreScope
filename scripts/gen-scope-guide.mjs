#!/usr/bin/env node
// gen-scope-guide.mjs — #1035 M1: the per-postnummer scope table, generated
// offline from the vendored meshguide.dk engine.
//
//   node scripts/gen-scope-guide.mjs            write the outputs
//   node scripts/gen-scope-guide.mjs --check    exit 1 if the checked-in outputs differ
//   node scripts/gen-scope-guide.mjs --out DIR  write into DIR instead (tests)
//   node scripts/gen-scope-guide.mjs --meshguide DIR
//                                               read the meshguide files from DIR
//                                               (a candidate upstream, #1035 M4)
//
// Inputs (all checked in):
//   internal/scopeguide/meshguide/    meshguide.dk @ ea9e83b, unmodified (README.md there)
//   internal/dagi/dagi/dagi-postnummer.json   DAGI postnumre: codes, names, street flags
//
// Outputs (checked in, read by internal/scopeguide):
//   internal/scopeguide/scopeguide-table.json
//       one row per DAGI postnummer (street postcodes grouped under the lowest
//       code of their name, as cmd/server/dagi.go does) with the postal scopes
//       meshguide recommends for it. Owner decision 4 on #1035: postal scopes
//       only where meshguide has postnumre (Fyn and Sjælland 3000–4793);
//       elsewhere the row has none, and only the region scopes and dk apply.
//       Because no postal scope is ever derived from DAGI geometry, the
//       generator reads no DAGI geometry at all: DAGI gives the key space.
//   internal/scopeguide/testdata/conformance.json
//       meshguide's scopesForPoint() for a grid over Denmark plus named points;
//       the Go lookup must reproduce it exactly.
//
// The region scopes depend on the exact position (meshguide's polygons
// overlap and cut across postnumre), so they are not in the table: the Go
// package hit-tests the vendored regions.json at runtime.
//
// Deterministic: no clock, no randomness, fixed key order; rerunning gives
// the same bytes (test-1035-scope-guide.js checks).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MG = path.join(ROOT, 'internal/scopeguide/meshguide');
const DAGI = path.join(ROOT, 'internal/dagi/dagi/dagi-postnummer.json');

export const UPSTREAM = {
  repo: 'github.com/twinoak/meshguide.dk',
  commit: 'ea9e83ba08bd09b7735c53ab8d522905850e6872',
};
// The vendored files, in the order their hashes are recorded.
export const VENDORED = ['lib/scopes.js', 'regions.json', 'postnumre/index.json', 'postnumre/fyn.json', 'postnumre/sjaelland.json', 'LICENSE'];
// MeshCore's RegionMap holds at most 32 entries (MAX_REGION_ENTRIES); '*' takes one.
export const MAX_SCOPES = 31;
// The conformance grid: Denmark's bounding box in fixed steps.
const GRID = { lat0: 54.5, lat1: 57.8, dlat: 0.05, lon0: 8.0, lon1: 15.2, dlon: 0.08 };
// Named points: meshguide's own test points and the M0 spot checks.
const NAMED = [
  ['Odense', 55.3959, 10.3883], ['Nyborg', 55.3154, 10.7961], ['Aarhus', 56.1629, 10.2039],
  ['København', 55.6760916, 12.568838], ['Hillerød', 55.9267, 12.3106], ['Marstal', 54.8553, 10.5183],
  ['Roskilde', 55.6415, 12.0803], ['Rønne', 55.1009, 14.7066], ['Aalborg', 57.0488, 9.9217],
  // #1420: cover both new region polygons explicitly (the grid misses Virum).
  ['Lemvig', 56.5487, 8.307], ['Virum', 55.795, 12.474],
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const round = (v) => Math.round(v * 1e4) / 1e4;

// groupStreetPostcodes mirrors dagiGroupStreetPostcodes in cmd/server/dagi.go:
// every postnummer sharing its name with a street postcode is keyed by the
// lowest code of that name.
export function groupStreetPostcodes(features) {
  const lowest = new Map();
  for (const f of features) if (f.street) lowest.set(f.name, '');
  for (const f of features) {
    if (!lowest.has(f.name)) continue;
    const low = lowest.get(f.name);
    if (low === '' || f.code < low) lowest.set(f.name, f.code);
  }
  const keyOf = new Map();
  for (const f of features) keyOf.set(f.code, lowest.has(f.name) ? lowest.get(f.name) : f.code);
  return keyOf;
}

export async function generate(mg = MG) {
  const hashes = {};
  for (const f of VENDORED) hashes[f] = sha256(fs.readFileSync(path.join(mg, f)));
  const engine = await import(pathToFileURL(path.join(mg, 'lib/scopes.js')).href);
  const regions = readJSON(path.join(mg, 'regions.json'));
  const index = readJSON(path.join(mg, 'postnumre/index.json'));
  const files = index.files.map((f) => readJSON(path.join(mg, 'postnumre', f.file)));
  const ds = engine.buildDataset(regions, files);

  const dagiRaw = fs.readFileSync(DAGI);
  const dagi = JSON.parse(dagiRaw);
  const features = dagi.features.map((f) => ({ code: f.code, name: f.name, street: !!f.street }));
  const keyOf = groupStreetPostcodes(features);

  const rows = [];
  const aliases = {};
  for (const f of [...features].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))) {
    const key = keyOf.get(f.code);
    if (key !== f.code) {
      if (ds.postnumre['dk' + f.code]) throw new Error(`grouped postnummer ${f.code} has meshguide data; grouping would hide it`);
      aliases[f.code] = key;
      continue;
    }
    const postal = ds.postnumre['dk' + f.code] ? engine.scopesFor(ds, 'dk' + f.code) : [];
    rows.push({ code: f.code, name: f.name, postal });
  }
  const dagiCodes = new Set(features.map((f) => f.code));
  const meshguideOnly = Object.keys(ds.postnumre).map((k) => k.slice(2)).filter((c) => !dagiCodes.has(c)).sort();

  const fixed = Object.keys(engine.FIXED_SCOPE_PARENTS);
  const points = [];
  const check = (name, lat, lon) => {
    const r = engine.scopesForPoint(ds, lat, lon);
    if (!r.hits.length) return;
    const total = fixed.length + r.scopes.length;
    if (total > MAX_SCOPES) throw new Error(`${name || lat + ',' + lon}: ${total} scopes > ${MAX_SCOPES}`);
    points.push(name ? { name, lat, lon, hits: r.hits, scopes: r.scopes } : { lat, lon, hits: r.hits, scopes: r.scopes });
  };
  for (const [name, lat, lon] of NAMED) check(name, lat, lon);
  for (let i = 0; ; i++) {
    const lat = round(GRID.lat0 + i * GRID.dlat);
    if (lat > GRID.lat1) break;
    for (let j = 0; ; j++) {
      const lon = round(GRID.lon0 + j * GRID.dlon);
      if (lon > GRID.lon1) break;
      check(null, lat, lon);
    }
  }

  const header = {
    format: 'corescope-scopeguide/1',
    generatedBy: 'scripts/gen-scope-guide.mjs',
    upstream: { ...UPSTREAM, files: hashes },
    dagi: { file: 'internal/dagi/dagi/dagi-postnummer.json', sha256: sha256(dagiRaw), generation: dagi.source.generation, features: features.length },
    rule: 'postal scopes only where meshguide has postnumre (Fyn, Sjælland 3000-4793); elsewhere region scopes and dk only (#1035 owner decision 4)',
    default: engine.FIXED_SCOPE_PARENTS.dk === 'eu' ? 'dk' : null,
    fixed,
    neighborDistM: engine.NEIGHBOR_DIST_M,
    maxScopes: MAX_SCOPES,
    meshguideOnly,
    universe: engine.allScopes(ds),
  };
  const table = serialize(header, 'postnumre', rows, { aliases });
  const conformance = serialize({ format: 'corescope-scopeguide-conformance/1', generatedBy: 'scripts/gen-scope-guide.mjs', grid: GRID }, 'points', points);
  return { table, conformance, stats: { rows: rows.length, aliases: Object.keys(aliases).length, withPostal: rows.filter((r) => r.postal.length).length, points: points.length } };
}

// serialize writes the header keys pretty-printed and the list one item per
// line, so a regenerated table diffs line by line.
function serialize(header, listKey, list, trailer = {}) {
  const lines = ['{'];
  for (const [k, v] of Object.entries(header)) lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  for (const [k, v] of Object.entries(trailer)) lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  lines.push(`  ${JSON.stringify(listKey)}: [`);
  list.forEach((item, i) => lines.push('    ' + JSON.stringify(item) + (i < list.length - 1 ? ',' : '')));
  lines.push('  ]', '}', '');
  return lines.join('\n');
}

export const OUTPUTS = { table: 'scopeguide-table.json', conformance: 'testdata/conformance.json' };

async function main(argv) {
  const checkOnly = argv.includes('--check');
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.join(ROOT, 'internal/scopeguide');
  const mgIdx = argv.indexOf('--meshguide');
  const out = await generate(mgIdx >= 0 ? path.resolve(argv[mgIdx + 1]) : MG);
  let stale = 0;
  for (const [k, rel] of Object.entries(OUTPUTS)) {
    const p = path.join(outDir, rel);
    if (checkOnly) {
      const have = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      if (have !== out[k]) { stale++; console.error(`stale: ${path.relative(ROOT, p)} differs from a regeneration`); }
    } else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, out[k]);
    }
  }
  console.log(`${checkOnly ? 'checked' : 'wrote'}: ${out.stats.rows} rows (${out.stats.withPostal} with postal scopes), ${out.stats.aliases} grouped codes, ${out.stats.points} conformance points`);
  if (stale) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.stack || e.message); process.exit(1); });
}
