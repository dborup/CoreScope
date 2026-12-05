'use strict';
// #1122 (#1167 review): scripts/wardriving-position-coverage.sh (#381) must
// count the "postnummer" positionSource too, so the printed per-source counts
// add up to totalObservers. Runs the shipped script with a mock curl on PATH
// that prints a fixture body: no server and no network is contacted.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'scripts/wardriving-position-coverage.sh');
let passed = 0;
let failed = 0;
let skipped = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('PASS ' + name); }
  catch (err) {
    if (err instanceof Skipped) { skipped++; console.log('SKIP ' + name + ': ' + err.message); return; }
    failed++; console.error('FAIL ' + name + ': ' + err.message);
  }
}
class Skipped extends Error {}
function has(tool) {
  return spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool], { encoding: 'utf8' }).status === 0;
}

// Two real, three postnummer, one IATA, one with no position. Names, ids
// and coordinates are synthetic.
const FIXTURE = {
  observers: [
    { observerId: 'o1', observerName: 'A', positionSource: 'real', lat: 56.1, lon: 10.2 },
    { observerId: 'o2', observerName: 'B', positionSource: 'real', lat: 55.4, lon: 10.4 },
    { observerId: 'o3', observerName: 'C', positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 2 },
    { observerId: 'o4', observerName: 'D', positionSource: 'postnummer', approxPostnummer: { code: '8000', name: 'Aarhus C' }, approxNeighborCount: 1 },
    { observerId: 'o5', observerName: 'E', positionSource: 'postnummer', approxPostnummer: { code: '5000', name: 'Odense C' }, approxNeighborCount: 3 },
    { observerId: 'o6', observerName: 'F', positionSource: 'iata', lat: 55.6, lon: 12.6 },
    { observerId: 'o7', observerName: 'G', positionSource: 'none' },
  ],
};

// runScript runs the script with a mock curl that records its argument and
// prints body. Returns the stdout line and the URL curl was asked for.
function runScript(body, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov1122-'));
  try {
    const bodyFile = path.join(dir, 'body.json');
    const urlFile = path.join(dir, 'url');
    fs.writeFileSync(bodyFile, JSON.stringify(body));
    const curl = path.join(dir, 'curl');
    fs.writeFileSync(curl, '#!/bin/sh\nfor a in "$@"; do last="$a"; done\nprintf %s "$last" > "' + urlFile + '"\ncat "' + bodyFile + '"\n');
    fs.chmodSync(curl, 0o755);
    const r = spawnSync('bash', [SCRIPT].concat(args), {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { PATH: dir + path.delimiter + process.env.PATH }),
    });
    assert.strictEqual(r.status, 0, 'script exit ' + r.status + ': ' + r.stderr);
    return { out: r.stdout.trim(), url: fs.readFileSync(urlFile, 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function counts(line) {
  const out = {};
  for (const m of line.matchAll(/(\w+)=(\S+)/g)) out[m[1]] = m[2];
  return out;
}

test('prints the postnummer count and the counts add up to the total', () => {
  if (!has('jq')) throw new Skipped('jq is not installed');
  const { out, url } = runScript(FIXTURE, ['http://localhost:9/', '24h']);
  assert.strictEqual(url, 'http://localhost:9/api/analytics/wardriving?window=24h');
  const c = counts(out);
  assert.strictEqual(c.window, '24h', out);
  assert.strictEqual(c.totalObservers, '7', out);
  assert.strictEqual(c.postnummer, '3', 'postnummer count missing or wrong: ' + out);
  assert.strictEqual(c.real, '2', out);
  assert.strictEqual(c.iata, '1', out);
  assert.strictEqual(c.none, '1', out);
  const sum = ['real', 'postnummer', 'iata', 'none'].reduce((s, k) => s + Number(c[k]), 0);
  assert.strictEqual(sum, Number(c.totalObservers), 'per-source counts do not add up: ' + out);
});

test('an empty response prints zero for every source', () => {
  if (!has('jq')) throw new Skipped('jq is not installed');
  const { out } = runScript({ observers: [] }, []);
  assert.strictEqual(out, 'window=7d totalObservers=0 real=0 postnummer=0 iata=0 none=0');
});

test('the header comment names the postnummer source', () => {
  const head = fs.readFileSync(SCRIPT, 'utf8').split('\nset -eu')[0].replace(/\n#\s*/g, '');
  assert(head.includes('"real"/"postnummer"/"iata"/"none"'), 'header does not list "real"/"postnummer"/"iata"/"none"');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
process.exit(failed ? 1 : 0);
