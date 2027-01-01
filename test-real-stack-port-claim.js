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

  // 5-8 (#2100): the claim helper's two races. Each case is forced, not left
  // to luck: a child process widens the window by sleeping inside the
  // filesystem call the race lives in, and a second process arrives inside it.
  const dir5 = dir;
  const CLAIM_DELAY = 1500;
  const childSrc = (delayFs) => `
    const fs = require('fs');
    const dir = ${JSON.stringify(dir5)};
    const inDir = (f) => typeof f === 'string' && f.startsWith(dir);
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const delayFs = ${JSON.stringify(delayFs)};
    if (delayFs === 'write') {
      // Every write into the claim dir is create, pause, then write.
      fs.writeFileSync = function (f, d, o) {
        const fd = fs.openSync(f, (o && o.flag) || 'w');
        sleep(${CLAIM_DELAY}); fs.writeSync(fd, String(d)); fs.closeSync(fd);
      };
    }
    if (delayFs === 'read') {
      // The first read of a claim is followed by a pause: the verdict "stale"
      // is old by the time it is acted on.
      const r = fs.readFileSync; let paused = false;
      fs.readFileSync = function (f) {
        const v = r.apply(this, arguments);
        if (!paused && inDir(f) && !/\\.(take|\\d)/.test(f.slice(dir.length))) { paused = true; sleep(${CLAIM_DELAY}); }
        return v;
      };
    }
    if (delayFs === 'unlink') {
      const u = fs.unlinkSync;
      fs.unlinkSync = function (f) { if (inDir(f)) sleep(${CLAIM_DELAY}); return u.apply(this, arguments); };
    }
    const { portFrom } = require(${JSON.stringify(HARNESS)});
    process.stdout.write('start\\n');
    portFrom(+process.env.FROM).then((p) => {
      process.stdout.write('port ' + p + '\\n');
      process.stdin.on('end', () => process.exit(0));
      process.stdin.resume();
    });`;
  const spawnClaimer = (from, delayFs) => {
    const c = spawn(process.execPath, ['-e', childSrc(delayFs)], { env: { ...process.env, FROM: String(from) } });
    let out = '';
    c.stdout.on('data', (d) => { out += d; c.emit('out'); });
    c.port = () => { const m = /port (\d+)/.exec(out); return m ? parseInt(m[1], 10) : null; };
    c.started = () => out.includes('start');
    c.closed = new Promise((r) => c.once('close', r));
    return c;
  };
  const until = (c, fn) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('child never answered')), 20000);
    const check = () => { if (fn()) { clearTimeout(t); res(); } };
    c.on('out', check); check();
  });
  const finish = async (...cs) => { cs.forEach((c) => c.stdin.end()); await Promise.all(cs.map((c) => c.closed)); };
  const race = async (from, delayA, delayB) => {
    const a = spawnClaimer(from, delayA);
    await until(a, () => a.started());
    await new Promise((r) => setTimeout(r, 300)); // B lands inside A's window
    const b = spawnClaimer(from, delayB || null);
    await Promise.all([until(a, () => a.port() !== null), until(b, () => b.port() !== null)]);
    const pa = a.port(), pb = b.port();
    await finish(a, b);
    return [pa, pb];
  };
  const left = (from) => fs.readdirSync(dir).filter((f) => { const n = parseInt(f, 10); return n >= from && n < from + 200; });

  // 5. A claim is never visible without its owner: a second process that
  // arrives while the first is still writing must not take the port.
  {
    const from = 18600;
    const [pa, pb] = await race(from, 'write');
    assert.notStrictEqual(pa, pb, 'a claim was visible before its owner was written: both got ' + pa);
    ok('a claim that is still being written is not taken over (' + pa + ', ' + pb + ')');
    assert.deepStrictEqual(left(from), [], 'claim files left behind: ' + left(from));
    ok('no claim or scratch files left after exit');
  }

  // 6. Two processes that both find a stale claim have one winner.
  {
    const from = 18650;
    fs.writeFileSync(path.join(dir, String(from)), '999999');
    const [pa, pb] = await race(from, 'unlink', 'unlink'); // both slow to remove: only the lock keeps one out
    assert.notStrictEqual(pa, pb, 'two processes both took over the stale claim: both got ' + pa);
    ok('a stale claim has one winner (' + pa + ', ' + pb + ')');
    assert.deepStrictEqual(left(from), [], 'claim files left behind: ' + left(from));
  }

  // 6b. A verdict "stale" that is old by the time it is acted on must not
  // remove the claim the first winner has made in the meantime.
  {
    const from = 18680;
    fs.writeFileSync(path.join(dir, String(from)), '999999');
    const [pa, pb] = await race(from, 'read');
    assert.notStrictEqual(pa, pb, 'a late takeover removed a live claim: both got ' + pa);
    ok('a stale verdict that arrives late does not steal the port (' + pa + ', ' + pb + ')');
    assert.deepStrictEqual(left(from), [], 'claim files left behind: ' + left(from));
  }

  // 7. An empty claim file left by a killed process is stale, not live.
  {
    const from = 18700;
    fs.writeFileSync(path.join(dir, String(from)), '');
    assert.strictEqual(await portFrom(from), from, 'an empty claim file was not taken over');
    ok('an empty claim file of a killed process is taken over');
  }

  // 8. Many processes at once, many rounds, with and without stale claims:
  // never two owners of one port. Unwidened, as CI runs it.
  {
    const PROCS = 8;
    for (let round = 0; round < 6; round++) {
      const from = 18750 + round * 30;
      const planted = [];
      if (round % 3 === 1) for (let i = 0; i < 4; i++) { planted.push(String(from + i)); fs.writeFileSync(path.join(dir, String(from + i)), '999999'); }
      if (round % 3 === 2) for (let i = 0; i < 4; i++) { planted.push(String(from + i)); fs.writeFileSync(path.join(dir, String(from + i)), ''); }
      const cs = Array.from({ length: PROCS }, () => spawnClaimer(from, null));
      await Promise.all(cs.map((c) => until(c, () => c.port() !== null)));
      const got = cs.map((c) => c.port());
      await finish(...cs);
      planted.forEach((f) => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* taken over and removed */ } });
      assert.strictEqual(new Set(got).size, PROCS, 'round ' + round + ': processes shared a port: ' + got);
    }
    ok('8 processes x 6 rounds (fresh, stale and empty claims) never share a port');
  }

  console.log('test-e2e-real-stack-port: ' + n + ' passed');
})().catch((e) => { console.error('FAIL: ' + e.message); process.exit(1); });
