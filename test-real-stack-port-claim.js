'use strict';
/* #2003 item 1: tests/e2e-real-stack.js portFrom must CLAIM the port it
 * returns. A free probe alone lets two runs that probe at the same time both
 * get the same port and collide when they bind. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const HARNESS = process.env.E2E_REAL_STACK || path.join(__dirname, 'tests', 'e2e-real-stack.js');
const { portFrom } = require(HARNESS);

const BASE = 18400; // fixed range inside 17000-19999
let n = 0;
function ok(msg) { n++; console.log('  ok - ' + msg); }

(async () => {
  // 1. Two callers that have not bound yet must not get the same port.
  const a = await portFrom(BASE);
  const b = await portFrom(BASE);
  assert.notStrictEqual(a, b, 'two portFrom calls returned the same port ' + a);
  ok('sequential claims differ (' + a + ', ' + b + ')');

  // 2. Separate processes started together get distinct ports.
  const child = `const {portFrom}=require(${JSON.stringify(HARNESS)});portFrom(${BASE + 50}).then(p=>{console.log(p);setTimeout(()=>process.exit(0),1500);});`;
  const run = () => new Promise((res) => { let out = ''; const c = spawn(process.execPath, ['-e', child]); c.stdout.on('data', d => out += d); c.on('close', () => res(parseInt(out, 10))); });
  const ports = await Promise.all([run(), run(), run(), run()]);
  assert.strictEqual(new Set(ports).size, 4, 'processes shared a port: ' + ports);
  ok('four concurrent processes get four distinct ports (' + ports.join(',') + ')');

  // 3. A claim whose owner is gone is taken over.
  const dir = path.join(os.tmpdir(), 'corescope-e2e-ports');
  const start = BASE + 120;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, String(start)), '999999'); // no such pid
  const c = await portFrom(start);
  assert.strictEqual(c, start, 'a stale claim was not taken over');
  ok('claim of a dead process is taken over');

  // 4. A claim of a live process is respected.
  const d = await portFrom(start);
  assert.notStrictEqual(d, start, 'a live claim was taken over');
  ok('claim of a live process is skipped');

  console.log('test-e2e-real-stack-port: ' + n + ' passed');
})().catch((e) => { console.error('FAIL: ' + e.message); process.exit(1); });
