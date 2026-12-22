#!/usr/bin/env node
/* test-1035-scope-guide.js — #1035 M1: the vendored meshguide engine and the
   generated per-postnummer scope table.

   1. The vendored files are byte-identical to the hashes README.md names
      (meshguide.dk @ ea9e83b), and meshguide's own point fixtures
      (tools/scopes.test.js upstream) still hold for the vendored engine.
   2. The generator is deterministic: two runs give the same bytes, and the
      checked-in outputs equal a regeneration (--check).
   3. Table spot checks: a Fyn postnummer, a Sjælland one, Aarhus, the
      Copenhagen K street group and Bornholm.

   Relates to #1035. */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = __dirname;
const MG = path.join(ROOT, 'internal/scopeguide/meshguide');
const GEN = path.join(ROOT, 'scripts/gen-scope-guide.mjs');
const TABLE = path.join(ROOT, 'internal/scopeguide/scopeguide-table.json');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const gen = (...args) => spawnSync(process.execPath, [GEN, ...args], { cwd: ROOT, encoding: 'utf8' });

(async () => {
  console.log('── #1035 M1 scope guide');

  await test('vendored files match the sha256 README.md names, and the README names commit ea9e83b', () => {
    const readme = fs.readFileSync(path.join(MG, 'README.md'), 'utf8');
    assert.ok(readme.includes('ea9e83ba08bd09b7735c53ab8d522905850e6872'), 'README must name the full commit');
    const rows = [...readme.matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|$/gm)];
    assert.strictEqual(rows.length, 6, 'six vendored files in the README table');
    for (const [, file, hash] of rows) assert.strictEqual(sha256(path.join(MG, file)), hash, file);
    assert.ok(/DO WHAT THE FUCK YOU WANT TO PUBLIC LICENSE/.test(fs.readFileSync(path.join(MG, 'LICENSE'), 'utf8')), 'WTFPL licence vendored');
  });

  await test('vendored directory is -text, so the hashed bytes survive checkout', () => {
    const out = spawnSync('git', ['check-attr', 'text', '--', 'internal/scopeguide/meshguide/regions.json'], { cwd: ROOT, encoding: 'utf8' }).stdout;
    assert.ok(/: text: unset$/m.test(out), out);
  });

  await test("meshguide's own point fixtures hold for the vendored engine", async () => {
    const eng = await import(pathToFileURL(path.join(MG, 'lib/scopes.js')).href);
    const read = (f) => JSON.parse(fs.readFileSync(path.join(MG, f), 'utf8'));
    const ds = eng.buildDataset(read('regions.json'), [read('postnumre/fyn.json'), read('postnumre/sjaelland.json')]);
    const want = [
      [55.3959, 10.3883, ['dk-fyn-odense', 'dk-fyn', 'dk5', 'dk50', 'dk52', 'dk53', 'dk54', 'dk500', 'dk5000']],
      [55.3154, 10.7961, ['dk-fyn-nyborg', 'dk-fyn', 'dk5', 'dk42', 'dk53', 'dk55', 'dk58', 'dk580', 'dk5800']],
      [56.1629, 10.2039, ['dk-aarhus', 'dk-mj', 'dk-oj', 'dk-jylland']],
      [55.6760916, 12.568838, ['dk-sjl', 'se12', 'oresund', 'dk-kbh']],
      [56, 6, []],
    ];
    for (const [lat, lon, scopes] of want) assert.deepStrictEqual(eng.scopesForPoint(ds, lat, lon).scopes, scopes, `${lat},${lon}`);
    assert.strictEqual(eng.allScopes(ds).length, 430);
  });

  await test('#1420: the updated scope polygons cover the new regions and revised Vestjylland border', async () => {
    const eng = await import(pathToFileURL(path.join(MG, 'lib/scopes.js')).href);
    const read = (f) => JSON.parse(fs.readFileSync(path.join(MG, f), 'utf8'));
    const ds = eng.buildDataset(read('regions.json'), [read('postnumre/fyn.json'), read('postnumre/sjaelland.json')]);
    const want = [
      [56.5487, 8.307, ['dk-mj', 'dk-jylland', 'dk-vj', 'dk-lemvig']],
      [55.795, 12.474, ['dk-sjl', 'se12', 'oresund', 'dk-nordsjaelland', 'dk-kbh', 'dk-virum-sorgenfri']],
      [55.95, 9.44, ['dk-mj', 'dk-oj', 'dk-jylland', 'dk-vj']],
      [55.45, 8.48, ['dk-sdk', 'dk-jylland']],
      [55.5, 8.16, []],
    ];
    for (const [lat, lon, scopes] of want) {
      const got = eng.scopesForPoint(ds, lat, lon);
      assert.deepStrictEqual(got.hits, scopes, `${lat},${lon} hits`);
      assert.deepStrictEqual(got.scopes, scopes, `${lat},${lon} scopes`);
    }
    for (const scope of ['dk-lemvig', 'dk-virum-sorgenfri']) assert.ok(eng.allScopes(ds).includes(scope), scope);
  });

  await test('the generator is deterministic: two runs write the same bytes', () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-a-'));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-b-'));
    try {
      for (const d of [a, b]) { const r = gen('--out', d); assert.strictEqual(r.status, 0, r.stderr); }
      for (const f of ['scopeguide-table.json', 'testdata/conformance.json']) {
        assert.ok(fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(path.join(b, f))), f + ' differs between runs');
      }
    } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
  });

  await test('the checked-in outputs equal a regeneration (--check)', () => {
    const r = gen('--check');
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  });

  const table = fs.existsSync(TABLE) ? JSON.parse(fs.readFileSync(TABLE, 'utf8')) : { postnumre: [], aliases: {} };
  const row = (code) => table.postnumre.find((r) => r.code === (table.aliases[code] || code));

  await test('table header pins meshguide ea9e83b, the DAGI asset and the scope universe', () => {
    assert.strictEqual(table.upstream.commit, 'ea9e83ba08bd09b7735c53ab8d522905850e6872');
    assert.strictEqual(table.dagi.sha256, sha256(path.join(ROOT, 'internal/dagi/dagi/dagi-postnummer.json')));
    assert.deepStrictEqual(table.fixed, ['eu', 'europe', 'dk']);
    assert.strictEqual(table.default, 'dk');
    assert.strictEqual(table.universe.length, 430);
    assert.deepStrictEqual(table.meshguideOnly, []);
  });

  await test('spot check: Fyn (5000 Odense C) has exactly meshguide\'s postal scopes', () => {
    assert.deepStrictEqual(row('5000'), { code: '5000', name: 'Odense C', postal: ['dk5', 'dk50', 'dk52', 'dk53', 'dk54', 'dk500', 'dk5000'] });
  });

  await test('spot check: Sjælland (3400 Hillerød) has meshguide\'s postal scopes and no DAGI-only neighbour (no dk29)', () => {
    const r = row('3400');
    assert.strictEqual(r.name, 'Hillerød');
    assert.deepStrictEqual(r.postal, ['dk3', 'dk32', 'dk33', 'dk34', 'dk35', 'dk340', 'dk3400']);
  });

  await test('spot check: Aarhus (8000) and Bornholm (3700 Rønne) have no postal scopes (owner decision 4)', () => {
    assert.deepStrictEqual(row('8000'), { code: '8000', name: 'Aarhus C', postal: [] });
    assert.deepStrictEqual(row('3700'), { code: '3700', name: 'Rønne', postal: [] });
  });

  await test('spot check: Copenhagen K street postcodes are one group under 1050', () => {
    assert.strictEqual(table.aliases['1051'], '1050');
    assert.strictEqual(table.aliases['1473'], '1050');
    assert.strictEqual(table.aliases['1799'], '1550');
    assert.strictEqual(table.aliases['1050'], undefined, 'the group key is a row, not an alias');
    assert.deepStrictEqual(row('1051'), { code: '1050', name: 'København K', postal: [] });
    assert.strictEqual(table.postnumre.filter((r) => r.name === 'København K').length, 1);
  });

  await test('only Fyn and Sjælland rows carry postal scopes, and every row fits the firmware cap', () => {
    const withPostal = table.postnumre.filter((r) => r.postal.length);
    assert.strictEqual(withPostal.length, 204);
    for (const r of withPostal) {
      const n = Number(r.code);
      assert.ok((n >= 3000 && n <= 4793) || (n >= 5000 && n <= 5999), r.code);
      assert.ok(table.fixed.length + r.postal.length <= table.maxScopes, r.code);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
