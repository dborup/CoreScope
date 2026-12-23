/* #1002 M2/M3 cleanup guard (review nits N2/N3):
 *  - N2: tests/e2e-phone-cpu.js has no user left, so it must not come back
 *    unless something requires it.
 *  - N3: the shard manifest's measurementNote for the M2/M3 perf suites must
 *    state the budgets the suites assert (read from the suite source). */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const constant = (src, name) => {
  const m = src.match(new RegExp('const ' + name + ' = (\\d+);'));
  assert(m, name + ' not found in suite source');
  return m[1];
};

let failed = 0;
function t(name, fn) {
  try { fn(); console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

const manifest = JSON.parse(read('scripts/e2e-shards.json'));
const all = [];
(function walk(v) {
  if (Array.isArray(v)) v.forEach(walk);
  else if (v && typeof v === 'object') { if (v.file) all.push(v); else Object.values(v).forEach(walk); }
})(manifest);
const noteOf = (file) => { const e = all.find((x) => x.file === file); assert(e, file + ' not in manifest'); return e.measurementNote; };

t('N2: tests/e2e-phone-cpu.js is gone while nothing requires it', () => {
  const helper = 'e2e-phone-cpu';
  const users = [];
  const scan = (dir) => {
    for (const f of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (f.name === 'node_modules' || f.name === '.git' || f.name.startsWith('_wt-')) continue;
      const rel = path.join(dir, f.name);
      if (f.isDirectory()) scan(rel);
      else if (/\.(js|sh|json|yml|yaml|md)$/.test(f.name) && f.name !== 'test-1002-perf-helper-cleanup.js' &&
               read(rel).includes(helper) && rel !== path.join('tests', helper + '.js')) users.push(rel);
    }
  };
  scan('.');
  if (users.length === 0) assert(!fs.existsSync(path.join(root, 'tests', helper + '.js')), 'unused helper still present');
});

t('N3: M2 measurementNote states the asserted 250 / 100 ms budgets', () => {
  const src = read('test-issue-1002-m2-dagi-comparison-e2e.js');
  const render = constant(src, 'RENDER_BUDGET_MS'), sort = constant(src, 'SORT_BUDGET_MS');
  const note = noteOf('test-issue-1002-m2-dagi-comparison-e2e.js');
  assert(note.includes('<= ' + render + ' ms') && note.includes('<= ' + sort + ' ms'), 'note lacks ' + render + '/' + sort + ' ms');
  assert(!/<= 150 ms|<= 50 ms/.test(note), 'note still states the old 150 / 50 ms budgets');
});

t('N3: M3 measurementNote states the asserted budget', () => {
  const src = read('test-issue-1002-m3-dagi-choropleth-e2e.js');
  const note = noteOf('test-issue-1002-m3-dagi-choropleth-e2e.js');
  const kommune = constant(src, 'PERF_BUDGET_MS'), postnummer = constant(src, 'POSTNUMMER_BUDGET_MS');
  assert(note.includes('budget of ' + kommune + ' ms for kommune and ' + postnummer + ' ms for postnummer'));
});

if (failed) { console.log(failed + ' failed'); process.exit(1); }
console.log('all passed');
