#!/usr/bin/env node
/* === CoreScope — tools/gateway-proto/console.js === */
'use strict';

// A repeater's USB console (examples/simple_repeater/main.cpp): a command
// ends with CR, every character is echoed, and a reply comes back as
// "  -> text". The console needs no password: it is for whoever holds the
// device. Used on the bench to check from outside the radio what a remote
// command did (e.g. `get acl`, which only the console offers).
//
//   node tools/gateway-proto/console.js --port /dev/cu.usbserial-0001 "get acl" ["ver" ...]
//
// The port is opened non-blocking and polled. A Node read stream on a
// USB-serial bridge left the process unable to exit on macOS.

const fs = require('fs');
const { execFileSync } = require('child_process');
const { sttyArgs } = require('./serial');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// Sends each command and collects what the console prints until the next
// one. Resolves with { onOpen, results: [{ command, output }] }.
async function runConsole(path, commands, opts) {
  const o = opts || {};
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
  const buf = Buffer.alloc(1024);
  let out = '';
  const drain = function () {
    for (;;) {
      let n = 0;
      try {
        n = fs.readSync(fd, buf, 0, buf.length, null);
      } catch (e) {
        if (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK') return;
        throw e;
      }
      if (n <= 0) return;
      out += buf.subarray(0, n).toString('utf8');
    }
  };
  const settle = async function (ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { drain(); await sleep(50); }
    drain();
  };
  try {
    execFileSync('stty', sttyArgs(path), { stdio: 'ignore' });
    await settle(o.settleMs || 500);
    const onOpen = out.replace(/\r/g, '');
    out = '';
    const results = [];
    for (let i = 0; i < commands.length; i++) {
      fs.writeSync(fd, commands[i] + '\r');
      await settle(o.waitMs || 1500);
      results.push({ command: commands[i], output: out.replace(/\r/g, '') });
      out = '';
    }
    return { onOpen: onOpen, results: results };
  } finally {
    fs.closeSync(fd);
  }
}

// `get acl` output: "ACL:" then one "<permissions hex> <public key hex>" line
// per saved entry (guests are left out). Returns [{ permissions, pubKey }].
function parseAcl(text) {
  const entries = [];
  const re = /^([0-9A-Fa-f]{2}) ([0-9A-Fa-f]{64})\s*$/gm;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    entries.push({ permissions: parseInt(m[1], 16), pubKey: m[2].toLowerCase() });
  }
  return entries;
}

function parseArgs(argv) {
  const args = { port: null, commands: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') { args.port = argv[++i]; }
    else args.commands.push(argv[i]);
  }
  if (!args.port) throw new Error('--port is required');
  if (!args.commands.length) throw new Error('give at least one command');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const r = await runConsole(args.port, args.commands);
  if (r.onOpen.trim()) console.log('[printed when the port opened]\n' + r.onOpen.trim());
  r.results.forEach(function (x) { console.log(x.output.trim()); });
  process.exit(0);
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('console: ' + e.message);
    process.exit(1);
  });
}

module.exports = { runConsole, parseAcl, parseArgs };
