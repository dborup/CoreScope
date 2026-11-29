#!/usr/bin/env node
'use strict';
// Runs ops/meshguide-sync/sync_areas.py --self-test (no network) and pins
// the properties the self-test must keep checking, so a gutted self-test
// cannot pass quietly. Relates to #740.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const script = path.join(__dirname, 'ops', 'meshguide-sync', 'sync_areas.py');
let failed = 0;
function ok(cond, msg) { if (cond) console.log('  ok   ' + msg); else { failed++; console.error('  FAIL ' + msg); } }

ok(fs.existsSync(script), 'sync_areas.py exists on master');
const src = fs.existsSync(script) ? fs.readFileSync(script, 'utf8') : '';
const r = spawnSync('python3', ['-I', script, '--self-test'], { encoding: 'utf8' });
ok(r.status === 0, '--self-test exits 0' + (r.status === 0 ? '' : '\n' + r.stdout + r.stderr));
for (const name of ['crosswalk-link', 'new-area-added', 'new-area-exact-case', 'city-scope-added',
  'known-gap-left-alone', 'vestjylland-linked', 'same-key-same-scope-updated', 'same-key-other-scope-skipped', 'same-key-bad-polygon-kept', 'same-key-idempotent', 'key-collision-warned', 'bad-polygon-rejected', 'legacy-regionScope-migrated',
  'exact-case-scope-kept', 'nothing-removed', 'dry-run-writes-nothing', 'lock-blocks-overlap',
  'write-failure-restores', 'backup-written', 'backup-keeps-mode', 'written-in-place', 'backup-names-unique',
  'wrong-shape-friendly', 'user-agent-honest', 'fetch-failure-nonzero']) {
  ok((r.stdout || '').includes('PASS ' + name), 'self-test reports PASS ' + name);
}
ok(/"DK_VJ": "dk-vj"/.test(src) && !/"CPH"|"SE_SKA"/.test(src), 'DK_VJ crosswalked; stale CPH/SE_SKA gaps gone');
const gaps = (src.match(/KNOWN_GAPS = \{[\s\S]*?\n\}/) || [''])[0];
ok(/"DK_SJ"/.test(gaps) && !/"DK_VJ"/.test(gaps), 'DK_SJ stays a known gap, DK_VJ is not one');
ok(/CoreScope/.test(src) && /github\.com\/dborup\/CoreScope/.test(src), 'User-Agent names CoreScope and its URL');
ok(/--config \/path\/to\/config\.json/.test(src), 'docstring uses a placeholder config path');
ok(!/\/opt\/corescope/.test(src), 'no deployment path in the script');
const nofn = spawnSync('python3', ['-I', script], { encoding: 'utf8' });
ok(nofn.status !== 0, 'no args: non-zero exit');
process.exit(failed ? 1 : 0);
