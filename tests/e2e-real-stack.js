'use strict';
/* Real-stack E2E harness: the real server and ingestor binaries against a
 * temp copy of the fixture database, with a minimal in-process MQTT 3.1.1
 * broker so the ingestor can start (CONNECT, SUBSCRIBE and PING; a suite
 * may publish a QoS 0 packet to every subscribed client with publish()). Every spawned process is registered, so stopAll()
 * stops it even when a start fails half-way, and each start gets its own
 * log file, so a wait never matches a line an earlier process wrote.
 *
 * The same broker and process handling as test-channel-proposals-e2e.js,
 * shared from here for new suites (#1018 M2d). */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

function startFakeBroker() {
  return new Promise((resolve) => {
    const sockets = new Set();
    const subscribed = new Set();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      sock.on('close', () => { sockets.delete(sock); subscribed.delete(sock); });
      sock.on('error', () => {});
      let buf = Buffer.alloc(0);
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (buf.length < 2) return;
          let len = 0, mult = 1, i = 1, complete = false;
          for (; i < buf.length && i <= 4; i++) {
            len += (buf[i] & 0x7f) * mult;
            mult *= 128;
            if ((buf[i] & 0x80) === 0) { complete = true; i++; break; }
          }
          if (!complete || buf.length < i + len) return;
          const type = buf[0] >> 4;
          const body = buf.slice(i, i + len);
          buf = buf.slice(i + len);
          if (type === 1) sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00])); // CONNACK accepted
          else if (type === 8) { // SUBSCRIBE → SUBACK granting QoS 0 per topic
            let n = 0;
            for (let p = 2; p + 2 <= body.length;) { p += 2 + body.readUInt16BE(p) + 1; n++; }
            sock.write(Buffer.from([0x90, 2 + n, body[0], body[1]].concat(new Array(n).fill(0))));
            subscribed.add(sock);
          } else if (type === 12) sock.write(Buffer.from([0xd0, 0x00])); // PINGRESP
          else if (type === 14) sock.end();
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => { sockets.forEach((s) => s.destroy()); server.close(); },
      // publish sends one QoS 0 PUBLISH to every subscribed client (the
      // broker does no topic matching: the ingestor subscribes to all) and
      // resolves with how many clients got it (#1018 advert-claim E2E).
      publish: (topic, payload) => {
        const t = Buffer.from(topic, 'utf8');
        const body = Buffer.concat([Buffer.from([t.length >> 8, t.length & 0xff]), t, Buffer.from(payload, 'utf8')]);
        const len = [];
        let n = body.length;
        do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; len.push(b); } while (n > 0);
        const pkt = Buffer.concat([Buffer.from([0x30].concat(len)), body]);
        subscribed.forEach((s) => s.write(pkt));
        return subscribed.size;
      },
    }));
  });
}

// portFrom resolves with the first free port from `from` up (13700 by
// default: other suites and agents use the lower ones). A free probe alone is
// not a claim: two runs that probe at the same time both see the port free and
// then collide when they bind. So the winner also takes a claim file named
// after the port, holding its pid; it is removed at exit, and a claim whose
// owner process is gone (or that is empty, left by an older helper that was
// killed) is taken over. E2E_PORT_FROM moves the default start (#2100):
//  - A claim appears complete or not at all: the pid is written to a private
//    scratch file, which is then hard-linked to the claim name (link fails if
//    the name exists), so no reader ever sees an empty claim.
//  - A stale claim has one winner: taking it over first needs an exclusive
//    `<port>.take` file; whoever loses that walks on to the next port, and the
//    winner re-reads the claim under the lock before removing it.
const os = require('os');
function claimDir() { return path.join(os.tmpdir(), 'corescope-e2e-ports'); }
function linkExclusive(target) {
  const scratch = target + '.' + process.pid + '.' + Math.random().toString(36).slice(2);
  fs.writeFileSync(scratch, String(process.pid), { flag: 'wx' });
  try { fs.linkSync(scratch, target); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { try { fs.unlinkSync(scratch); } catch (e2) { /* already gone */ } }
}
function ownerAlive(text) {
  const owner = parseInt(text, 10);
  if (!(owner > 0)) return false;
  try { process.kill(owner, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function claimPort(p) {
  fs.mkdirSync(claimDir(), { recursive: true });
  const file = path.join(claimDir(), String(p));
  const mine = () => {
    process.on('exit', () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file); } catch (e) { /* gone */ } });
    return true;
  };
  if (linkExclusive(file)) return mine();
  let seen;
  try { seen = fs.readFileSync(file, 'utf8'); } catch (e) { return false; }
  if (ownerAlive(seen)) return false;
  const lock = file + '.take';
  if (!linkExclusive(lock)) return false; // another process is taking it over
  try {
    let again;
    try { again = fs.readFileSync(file, 'utf8'); } catch (e) { again = null; }
    if (again !== null && again !== seen) return false; // changed hands meanwhile
    if (again !== null) fs.unlinkSync(file);
    return linkExclusive(file) && mine();
  } finally { try { fs.unlinkSync(lock); } catch (e) { /* already gone */ } }
}
function portFrom(from) {
  const start = from || parseInt(process.env.E2E_PORT_FROM, 10) || 13700;
  const tryPort = (p) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    // Every interface, not only 127.0.0.1: on macOS a bind to 127.0.0.1
    // succeeds next to another process's wildcard listener, and the suite's
    // http://localhost then reaches that process instead of its own server.
    s.listen(p, () => s.close(() => resolve(true)));
  });
  return (async () => {
    for (let p = start; p < start + 200; p++) if (await tryPort(p) && claimPort(p)) return p;
    throw new Error('no free port from ' + start);
  })();
}

function createProcesses(dir) {
  const children = new Set();
  let count = 0;
  function start(label, bin, args) {
    const logFile = path.join(dir, label + '-' + (++count) + '.log');
    const out = fs.openSync(logFile, 'w');
    // The ingestor writes its stats file, and the server reads it, in this
    // stack's dir, not the shared /tmp default a later suite's server would
    // read (#1092 review G1).
    const env = { ...process.env, CORESCOPE_INGESTOR_STATS: path.join(dir, 'ingestor-stats.json') };
    const child = spawn(bin, args, { stdio: ['ignore', out, out], env });
    fs.closeSync(out);
    child.label = label;
    child.logFile = logFile;
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  }
  async function stop(child) {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    const t = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(t);
  }
  return {
    start,
    stop,
    async stopAll() { for (const c of Array.from(children)) await stop(c); },
    logHas(child, re) { try { return re.test(fs.readFileSync(child.logFile, 'utf8')); } catch (e) { return false; } },
  };
}

async function waitFor(what, fn, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('timed out waiting for ' + what + (last ? ': ' + last.message : ''));
}

module.exports = { startFakeBroker, portFrom, createProcesses, waitFor };
