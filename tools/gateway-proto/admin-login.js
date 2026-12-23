#!/usr/bin/env node
/* === CoreScope — tools/gateway-proto/admin-login.js === */
'use strict';

// Step 4 of the gateway prototype: an admin login from a throwaway key, one
// read-only CLI command, then the key removes itself with setperm. A
// blank-password login from the same key at the end is the check: a key
// still in the access list gets admin back without a password, a removed
// one gets guest.
//
//   node tools/gateway-proto/admin-login.js --port /dev/cu.usbmodem1101 --to <public key, 64 hex>
//       [--command ver] [--wait 20] [--freq 869.618] [--bw 62.5] [--sf 8] [--cr 8]
//
// The admin password is typed at a hidden prompt. It is not echoed, logged
// or stored; only a terminal is read from; the bytes are zeroed once the
// login is sealed, and the sealed login is not printed either.
//
// From examples/simple_repeater/MyMesh.cpp:
//  - an admin login keeps the key in the access list (saved to flash 5 s later);
//  - CLI commands are TXT_MSG of type CLI_DATA, from admins only, and each
//    needs a timestamp above the one before (an equal one is a retry: not run);
//  - "NN|" in front of a command comes back in front of its reply, which is
//    how replies are matched to commands here;
//  - `setperm <key> 0` deletes the entry. When a key removes itself the reply
//    goes out through the entry's slot after the list has shifted, so the
//    "OK" may not reach us. The blank login afterwards is the real check.

const dg = require('./datagram');
const gl = require('./guest-login');
const { createMeshCrypto } = require('./mc-crypto');
const provider = require('./node-provider');
const { toHex } = require('./bytes');
const { openRadioSession } = require('./radio-session');
const { readHidden } = require('./prompt');

// Read-only commands only: this step must not change the repeater beyond
// its own key's entry.
const READ_ONLY_COMMANDS = ['ver', 'get name', 'get radio', 'get role', 'clock'];

function parseArgs(argv) {
  const args = { port: null, to: null, command: 'ver', wait: 20, freq: 869.618, bw: 62.5, sf: 8, cr: 8 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === '--port') { args.port = v; i++; }
    else if (a === '--to') { args.to = v; i++; }
    else if (a === '--command') { args.command = v; i++; }
    else if (a === '--wait') { args.wait = Number(v); i++; }
    else if (a === '--freq') { args.freq = Number(v); i++; }
    else if (a === '--bw') { args.bw = Number(v); i++; }
    else if (a === '--sf') { args.sf = Number(v); i++; }
    else if (a === '--cr') { args.cr = Number(v); i++; }
    else throw new Error('unknown argument: ' + a);
  }
  if (!args.port) throw new Error('--port is required');
  args.to = gl.parseTarget(args.to);
  if (READ_ONLY_COMMANDS.indexOf(args.command) < 0) throw new Error('--command must be one of: ' + READ_ONLY_COMMANDS.join(', '));
  if (!(args.wait > 0)) throw new Error('--wait must be a positive number of seconds');
  if (!(args.sf >= 5 && args.sf <= 12)) throw new Error('--sf must be 5 to 12');
  if (!(args.cr >= 5 && args.cr <= 8)) throw new Error('--cr must be 5 to 8');
  return args;
}

// A pick for session.waitFor: the CLI reply that carries this prefix.
function cliAnswer(prefix) {
  return function (reply) {
    const t = reply.cli && reply.cli.text;
    return t && t.indexOf(prefix + '|') === 0 ? t.slice(prefix.length + 1) : null;
  };
}

// What the final blank login says about the self-removal.
function verdict(check) {
  if (!check) return { code: 1, text: 'INCONCLUSIVE: no answer to the blank login, so the removal is not confirmed.' };
  if (check.login.isAdmin) return { code: 2, text: 'FAIL: the key still gets admin without a password, so its entry was not removed.' };
  return { code: 0, text: 'PASS: the same key now gets ' + check.login.role + ' without a password, so its admin entry is gone.' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const log = function (s) { console.log(new Date().toISOString().slice(11, 19) + '  ' + s); };
  const mc = createMeshCrypto(provider);
  const target = args.to;
  const me = await dg.newIdentityFor(mc, target);   // throwaway, never stored, its hash not the target's
  const keyHex = toHex(me.pubKey);
  const secret = await mc.sharedSecret(me, target);
  log('target ' + toHex(target).slice(0, 8) + '…, throwaway client key ' + keyHex);
  log('if this run stops before the end, remove the key on the repeater with: setperm ' + keyHex + ' 0');

  const password = await readHidden('Admin password for the repeater (nothing is shown while you type): ', process.stdin, process.stdout);
  if (password.length === 0) {
    log('no password typed; nothing was sent.');
    process.exit(1);
  }
  if (password.length > dg.MAX_LOGIN_PASSWORD) log('note: only the first ' + dg.MAX_LOGIN_PASSWORD + ' bytes are sent, as the firmware does.');

  let session = null;
  let loginRaw = null;
  try {
    loginRaw = await gl.buildLogin(mc, me, target, secret, Math.floor(Date.now() / 1000), false, password);
    session = await openRadioSession({
      port: args.port, radio: args, targetHex: toHex(target), log: log,
      read: function (pkt) { return gl.readReply(mc, pkt, me, target, secret); },
    });
  } finally {
    password.fill(0);
  }
  const finish = function (code) { session.close(); process.exit(code); };
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  // 1. Admin login. Its timestamp is the first in the rising series.
  let tag = Math.floor(Date.now() / 1000);
  const loginWait = session.waitFor(gl.loginAnswer, args.wait);
  await session.send(loginRaw, 'admin login (direct, no hops, password from the prompt)', { hideBytes: true });
  const got = await loginWait;
  if (!got) {
    log('no login answer in ' + args.wait + ' s. A wrong password gets no answer at all.');
    log('If the answer was only lost, the key may be saved as admin: check `get acl` on the console.');
    return finish(1);
  }
  const l = got.login;
  log('LOGIN: role ' + l.role + (l.isAdmin ? ' (ADMIN)' : '') + ', permissions 0x' + l.permissions.toString(16) + ', firmware level ' + l.firmwareLevel);
  if (!l.isAdmin) {
    log('not admin, so nothing was saved for this key (only admin logins are kept). Stopping.');
    return finish(1);
  }
  const routes = gl.loginRoutes(got.reply);
  await session.send(await gl.buildPath(mc, me, target, secret, routes.toTarget, routes.back, await provider.randomBytes(4)), 'path to us');
  await sleep(500);

  const cli = async function (prefix, command) {
    const ts = ++tag;
    const wait = session.waitFor(cliAnswer(prefix), args.wait);
    await session.send(await gl.buildCli(mc, me, target, secret, routes.toTarget, ts, prefix + '|' + command), 'CLI "' + prefix + '|' + command + '"');
    return wait;
  };

  // 2. One read-only command.
  const read = await cli('01', args.command);
  log(read === null ? 'no answer to "' + args.command + '" in ' + args.wait + ' s.' : 'CLI ' + args.command + ' -> ' + read);

  // 3. The key removes itself.
  const removed = await cli('02', 'setperm ' + keyHex + ' 0');
  log(removed === null ? 'no answer to setperm (possible when entries come after ours; the login below decides).' : 'CLI setperm -> ' + removed);

  // 4. Check with a blank-password login from the same key.
  await sleep(1000);
  const checkWait = session.waitFor(gl.loginAnswer, args.wait);
  await session.send(await gl.buildLogin(mc, me, target, secret, ++tag, false, ''), 'check: blank-password login, same key');
  const v = verdict(await checkWait);
  log(v.text);
  if (v.code !== 0) log('To remove the key by hand: setperm ' + keyHex + ' 0');
  finish(v.code);
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('admin-login: ' + e.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, cliAnswer, verdict, READ_ONLY_COMMANDS };
