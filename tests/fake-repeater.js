/**
 * A simulated MeshCore repeater for the gateway downlink tests:
 * it opens what the browser sends through the gateway and answers the way
 * examples/simple_repeater/MyMesh.cpp does, with the real sealing code
 * (public/mesh-remote.js). Used by test-node-remote.js (the session, in
 * Node) and test-node-remote-e2e.js (the node page, in a browser).
 *
 *   - ANON_REQ with data[4] == 0 or >= ' ' is a login (onAnonDataRecv,
 *     handleLoginReq). A blank password from a key in the ACL logs in with
 *     its stored permissions, with no replay check. Otherwise the password
 *     is checked against the admin, read-only and guest passwords; a new
 *     login whose timestamp is not above the key's last is a replay and gets
 *     no answer. An admin login is saved (flash); admins are never evicted.
 *     The answer is clock | 0 | 0 | isAdmin | perms | rand4 | firmware
 *     level, the clock from getCurrentTimeUnique (it only rises); a DIRECT
 *     login is answered DIRECT along the key's out_path when it has one,
 *     else by flood (a flood login forgets the out_path);
 *   - ANON_REQ_TYPE_BASIC (3) with a reply path is answered DIRECT along it:
 *     the sender's timestamp | its clock | features (handleAnonClockReq);
 *   - PATH and REQ count only from a key in the ACL (onPeerDataRecv,
 *     onPeerPathRecv): a PATH stores the out_path and is not answered; a
 *     REQ whose tag is not above the key's last_req_timestamp is a replay
 *     and gets no answer; else it is answered with its tag first (status:
 *     RepeaterStats, 56 bytes; telemetry: Cayenne LPP, 4.12 V, 31.4 °C;
 *     access list, admins only: tag | each entry with permissions other
 *     than 0 as its 6-byte key prefix | permissions, and no answer at 24
 *     entries or more), DIRECT along the out_path when there is one, else
 *     by flood;
 *   - fake.setperm(keyHex, perms) is `setperm` from the owner's own client
 *     (applyPermissions): the key goes into the ACL with those permissions,
 *     its secret computed from the public key alone; 0 removes it.
 *   - TXT_MSG counts only from an admin in the ACL (onPeerDataRecv): text
 *     type 0, 1 or 3, valid UTF-8 text; a timestamp below the key's last is
 *     a replay and gets nothing, an equal one is a retry and gets no reply.
 *     handleCommand reflects a two-character "NN|" prefix when the command
 *     is longer than 4 characters, and knows `ver`, `get name`, `clock` and
 *     `setperm <hex> <n>` (else "Unknown command"), parsed as
 *     simple_repeater's MyMesh does: no second space "Err - bad params";
 *     hex of odd length or longer than 64 "Err - bad pubkey" (other
 *     characters read as 0, as Utils::fromHex does); n as atoi, 8 bits.
 *     ClientACL::applyPermissions then: a guest role (n & 3 == 0) deletes
 *     the first ACL entry whose key starts with the hex bytes (an empty hex
 *     matches the first entry); another role needs all 32 bytes; else, or
 *     with no such entry, "Err - invalid params". The reply is its
 *     unique clock (+1 when it equals the command's timestamp) |
 *     TXT_TYPE_CLI_DATA << 2 | text, DIRECT along the out_path when there
 *     is one, else by flood. fake.commands lists the commands it read;
 *     opts.silent 'cli' reads them and answers none.
 *     As in the firmware, the reply goes out for the entry its client
 *     pointer names after the command: a removal at or before the sender's
 *     own entry, when the sender's is not the last, shifts the next entry
 *     there, so the reply carries that entry's hash and goes by its path,
 *     still sealed with the sender's secret.
 *   - The path hash size of an answer: a flooded one takes the
 *     request's (sendFloodReply(…, packet->getPathHashSize())); a DIRECT one
 *     takes the stored out_path's or the supplied reply path's, as
 *     sendDirect copies that length byte. The answers carry no hops here:
 *     the observer hears the repeater directly.
 *
 * createFakeRepeater({ mc, MC, MR, identity, clock, emit, setTimer, opts }):
 *   identity  the repeater's key (a test key; mc.identityFromSeed)
 *   clock     its clock in seconds (tests may move it; logins see it rise)
 *   emit(raw, hash)  called with each packet it sends
 *   setTimer(fn, ms)  optional, schedules the copies of floodCopies and
 *                     hopCopies (setTimeout without it): a test that gives
 *                     the session a fake clock gives the same one here
 *   opts.admin      its admin password is blank: a blank login is admin
 *   opts.guestPassword  a guest password; 'login' in opts.silent sets one
 *   opts.silent     'login' | 'clock' | 'status' | 'cli': answer nothing to that
 *   opts.duplicate  send the clock answer twice (two observers' copies)
 *   opts.before(fake)  awaited just before the login answer goes out
 *   opts.loginRandom   the login answer's 4 random bytes, hex (default a1b2c3d4)
 *   opts.floodCopies   ms after each flooded packet it sends when that packet
 *                      is heard again with the same hash (a relay's copy)
 *   opts.losePaths     the first n PATHs (true: all) are lost on the way
 *   opts.loseAnswers   { status, telemetry, list }: the first n answers of
 *                      that kind are lost on the way back; the request was
 *                      handled (its tag taken), only no one hears the answer
 *                      (fake.answersLost counts them)
 *   opts.hopCopies     a DIRECT answer along a stored out_path with hops is
 *                      heard as the repeater sends it (the whole path), then
 *                      at each given ms as the next hop passes it on (the
 *                      path one hop shorter), the same transmission
 * Returns fake = { handle(raw), setperm(keyHex, perms), answer(type, route, body), send, acl,
 * client, secret, outPath, lastSilentTag, clock, flashWrites, identity, commands, lastCliTo }.
 * lastCliTo is the key the last CLI reply was addressed to. regions are the
 * names region put took, savedRegions those the last region save kept.
 * client and secret are those of the key heard last, outPath its out_path.
 *
 * The keys are the firmware's lib/ed25519 test keys, not anyone's.
 */
'use strict';

const SEED_B = 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf';
const PERM_GUEST = 0;
const PERM_READ_ONLY = 1;
const PERM_ADMIN = 3;
const FIRMWARE_VER_LEVEL = 2;
const MAX_LISTED = 23; // 24 entries no longer fit one reply (createDatagram refuses more than 167 bytes)

function createFakeRepeater(deps) {
  const { mc, MC, MR, identity } = deps;
  const opts = deps.opts || {};
  const later = deps.setTimer || setTimeout;
  const { fromHex, toHex, concat, u32le } = MC;
  const adminPassword = opts.admin ? '' : 'password';
  const guestPassword = opts.guestPassword != null ? opts.guestPassword : opts.silent === 'login' ? 'secret' : '';
  let hashSeq = 0;
  let lastUnique = 0;
  const acl = new Map(); // key hex → { pub, secret, perms, lastTs, lastReqTs, outPath }
  const fake = {
    identity: identity, clock: deps.clock || 1796385600, acl: acl, flashWrites: 0, regions: [], savedRegions: [],
    client: null, secret: null, outPath: null, lastSilentTag: null, commands: [], pathsLost: 0, answersLost: { status: 0, telemetry: 0, list: 0 },
  };
  // opts.floodCopies: ms after a flooded packet when the observer hears it
  // again, passed on by a repeater nearby (the same transmission and hash).
  function send(raw, hash) {
    const h = hash || ('fake-' + (++hashSeq));
    deps.emit(raw, h);
    if (Array.isArray(opts.floodCopies) && MR.parsePacket(raw).routeType === MR.ROUTE.FLOOD) {
      opts.floodCopies.forEach(function (ms) { later(function () { deps.emit(raw, h); }, ms); });
    }
  }
  fake.send = send;
  // A login or request answer; see opts.hopCopies.
  function sendAnswer(c, raw) {
    const out = c.outPath;
    const hops = [];
    if (out) for (let i = 0; i < out.path.length; i += out.hashSize) hops.push(toHex(out.path.subarray(i, i + out.hashSize)));
    if (!Array.isArray(opts.hopCopies) || !hops.length || MR.parsePacket(raw).routeType !== MR.ROUTE.DIRECT) return send(raw);
    const pkt = MR.parsePacket(raw);
    const along = (path) => MR.encodePacket({ routeType: pkt.routeType, payloadType: pkt.payloadType, path: path, hashSize: out.hashSize, payload: pkt.payload });
    const h = 'fake-' + (++hashSeq);
    deps.emit(along(hops), h);
    opts.hopCopies.forEach(function (ms, i) {
      if (i < hops.length) later(function () { deps.emit(along(hops.slice(i + 1)), h); }, ms);
    });
  }
  async function seal(to, type, route, body, hashSize) {
    return MR.encodePacket({ routeType: route, payloadType: type, path: [], hashSize: hashSize || 1,
      payload: await MR.sealDatagram(mc, identity.pubKey, to.pub, to.secret, body) });
  }
  fake.answer = function (type, route, body) { return seal({ pub: fake.client, secret: fake.secret }, type, route, body); };
  function routeTo(c) { return c.outPath ? MR.ROUTE.DIRECT : MR.ROUTE.FLOOD; }
  // The answer's path hash size: the out_path's, else the request's.
  function widthTo(c, pkt) { return c.outPath ? c.outPath.hashSize : pkt.hashSize; }
  function current(c) { fake.client = c.pub; fake.secret = c.secret; fake.outPath = c.outPath; }

  async function login(pkt, sender, secret, ts, password) {
    const key = toHex(sender);
    let c = password === '' ? acl.get(key) : null;
    if (!c) {
      let perms;
      if (password === adminPassword) perms = PERM_ADMIN;
      else if (opts.roPassword && password === opts.roPassword) perms = PERM_READ_ONLY;
      else if (password === guestPassword) perms = PERM_GUEST;
      else return; // wrong password: no answer
      c = acl.get(key) || { pub: Uint8Array.from(sender), secret: secret, perms: 0, lastTs: 0, lastReqTs: 0, outPath: null };
      if (ts <= c.lastTs) return; // a replayed login
      c.lastTs = ts;
      c.perms = (c.perms & ~3) | perms;
      c.secret = secret;
      acl.set(key, c);
      if (perms === PERM_ADMIN) fake.flashWrites++;
    }
    if (pkt.routeType === MR.ROUTE.FLOOD) c.outPath = null;
    current(c);
    lastUnique = Math.max(fake.clock, lastUnique + 1);
    const isAdmin = (c.perms & 3) === PERM_ADMIN ? 1 : 0;
    const answer = concat(u32le(lastUnique), fromHex('0000'), new Uint8Array([isAdmin, c.perms]), fromHex(opts.loginRandom || 'a1b2c3d4'), new Uint8Array([FIRMWARE_VER_LEVEL]));
    if (opts.before) await opts.before(fake);
    sendAnswer(c, await seal(c, MR.PAYLOAD.RESPONSE, routeTo(c), answer, widthTo(c, pkt)));
  }

  fake.setperm = async function (keyHex, perms) {
    const pub = fromHex(keyHex);
    const key = toHex(pub);
    if (perms === 0) { acl.delete(key); return; }
    const c = acl.get(key) || { pub: pub, secret: await mc.sharedSecret(identity, pub), perms: 0, lastTs: 0, lastReqTs: 0, outPath: null };
    c.perms = perms;
    acl.set(key, c);
    if ((perms & 3) === PERM_ADMIN) fake.flashWrites++;
  };

  // handleCommand's answer to a command without its prefix.
  async function command(text) {
    if (text.startsWith('setperm ')) {
      const rest = text.slice(8);
      const sp = rest.indexOf(' ');
      if (sp < 0) return 'Err - bad params';
      const hex = rest.slice(0, sp);
      if (hex.length > 64 || hex.length % 2) return 'Err - bad pubkey';
      const nib = (ch) => (/[0-9a-fA-F]/.test(ch) ? ch.toLowerCase() : '0');
      const want = Array.from(hex, nib).join('');
      const perms = (parseInt(rest.slice(sp + 1), 10) || 0) & 0xff;
      if ((perms & 3) === PERM_GUEST) {
        const key = Array.from(acl.keys()).find((k) => k.startsWith(want));
        if (!key) return 'Err - invalid params';
        acl.delete(key);
        return 'OK';
      }
      if (want.length < 64) return 'Err - invalid params';
      await fake.setperm(want, perms);
      return 'OK';
    }
    if (text === 'ver') return 'v1.19.0-fake (Build: 08-Dec-2026)';
    if (text === 'get name') return '> ' + (opts.name || 'Fake Hill');
    if (text === 'clock') return '12:00 - 8/12/2026 UTC';
    // formatNeighborsReply: opts.neighbors as the lines, or -none-.
    if (text === 'neighbors') return opts.neighbors || '-none-';
    // A few of handleRegionCmd's answers: the bare region's tree
    // (RegionMap::exportTo, one scope a line) as opts.regionList, put and
    // save.
    if (text === 'region') return opts.regionList || '*^ F';
    const put = /^region put (\S+)$/.exec(text);
    if (put) { fake.regions.push(put[1]); return 'OK - (flood allowed)'; }
    if (text === 'region save') { fake.savedRegions = fake.regions.slice(); return 'OK'; }
    return 'Unknown command';
  }

  // A CLI command (onPeerDataRecv's TXT_MSG branch, then handleCommand).
  async function cli(c, data, pkt) {
    if ((c.perms & 3) !== PERM_ADMIN || data.length <= 5) return;
    const flags = data[4] >> 2;
    if (flags !== 0 && flags !== 1 && flags !== 3) return;
    let end = 5;
    while (end < data.length && data[end] !== 0) end++;
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(5, end)); } catch (e) { return; }
    if (data.subarray(end).some((b) => b !== 0)) return; // isValidUtf8TextAndPadding
    const ts = MC.readU32le(data, 0);
    if (ts < c.lastTs) return; // a replay
    const retry = ts === c.lastTs;
    c.lastTs = ts;
    text = text.replace(/^ +/, '');
    fake.commands.push(text);
    if (retry || opts.silent === 'cli') return;
    let prefix = '';
    if (text.length > 4 && text[2] === '|') { prefix = text.slice(0, 3); text = text.slice(3); }
    const before = Array.from(acl.values());
    const at = before.indexOf(c);
    const reply = prefix + (await command(text));
    // The client pointer after the command: a removal at or before the
    // sender's entry shifts the next one into its slot, unless the sender's
    // was the last (its stale copy stays there).
    const removed = before.findIndex((x) => !acl.has(toHex(x.pub)));
    const to = removed >= 0 && removed <= at && at < before.length - 1 ? before[at + 1] : c;
    lastUnique = Math.max(fake.clock, lastUnique + 1);
    if (lastUnique === ts) lastUnique++; // the two timestamps must differ
    const body = concat(u32le(lastUnique), new Uint8Array([MR.TXT_TYPE_CLI_DATA << 2]), MC.utf8(reply));
    fake.lastCliTo = to.pub;
    send(await seal({ pub: to.pub, secret: c.secret }, MR.PAYLOAD.TXT_MSG, routeTo(to), body, widthTo(to, pkt)));
  }

  // The ACL client a datagram is from, and its plaintext (MAC checked).
  async function fromClient(pkt) {
    for (const c of acl.values()) {
      if (c.pub[0] !== pkt.payload[1]) continue;
      const data = await mc.macThenDecrypt(c.secret, pkt.payload.subarray(2));
      if (data) return { c: c, data: data };
    }
    return null;
  }

  fake.handle = async function (raw) {
    const pkt = MR.parsePacket(raw);
    if (!pkt || pkt.payload.length < 2 || pkt.payload[0] !== identity.pubKey[0]) return;
    if (pkt.payloadType === MR.PAYLOAD.ANON_REQ) {
      const sender = pkt.payload.subarray(1, 33);
      const secret = await mc.sharedSecret(identity, sender);
      const data = await mc.macThenDecrypt(secret, pkt.payload.subarray(33));
      if (!data) return;
      fake.client = Uint8Array.from(sender); // the tests open what this key sent
      fake.secret = secret;
      const ts = MC.readU32le(data, 0);
      if (data[4] === 0 || data[4] >= 0x20) {
        let end = 4;
        while (end < data.length && data[end] !== 0) end++;
        return login(pkt, sender, secret, ts, new TextDecoder().decode(data.subarray(4, end)));
      }
      if (data[4] === MR.ANON_REQ_TYPE.BASIC && pkt.routeType === MR.ROUTE.DIRECT) {
        if (opts.silent === 'clock') return;
        const reply = concat(u32le(ts), u32le(fake.clock - 7), fromHex('81'));
        const raw2 = await seal({ pub: sender, secret: secret }, MR.PAYLOAD.RESPONSE, MR.ROUTE.DIRECT, reply, (data[5] >> 6) + 1);
        send(raw2, 'clock-' + ts);
        if (opts.duplicate) send(raw2, 'clock-' + ts); // another observer's copy: the same transmission
      }
      return;
    }
    if (pkt.payloadType !== MR.PAYLOAD.PATH && pkt.payloadType !== MR.PAYLOAD.REQ && pkt.payloadType !== MR.PAYLOAD.TXT_MSG) return;
    // opts.losePaths: the first n PATHs (true: every one) never reach it,
    // as one sent into a flood's copies (fake.pathsLost counts them).
    if (pkt.payloadType === MR.PAYLOAD.PATH && (opts.losePaths === true || fake.pathsLost < (opts.losePaths || 0))) {
      fake.pathsLost++;
      return;
    }
    const got = await fromClient(pkt);
    if (!got) return; // not a client: the firmware ignores it
    const { c, data } = got;
    if (pkt.payloadType === MR.PAYLOAD.TXT_MSG) return cli(c, data, pkt);
    if (pkt.payloadType === MR.PAYLOAD.PATH) {
      c.outPath = MR.parsePathReturn(data);
      current(c);
      return;
    }
    const tag = MC.readU32le(data, 0);
    if (tag <= c.lastReqTs) return; // a replayed request
    const type = data[4];
    if (opts.silent === 'status' && type === MR.REQ_TYPE_GET_STATUS) { fake.lastSilentTag = tag; return; }
    let body;
    if (type === MR.REQ_TYPE_GET_STATUS) {
      const stats = new Uint8Array(56);
      const v = new DataView(stats.buffer);
      v.setUint16(0, 4123, true); v.setInt16(4, -118, true); v.setInt16(6, -97, true); v.setUint32(20, 90061, true); v.setInt16(42, -26, true);
      body = concat(u32le(tag), stats);
    } else if (type === MR.REQ_TYPE_GET_TELEMETRY_DATA) {
      body = concat(u32le(tag), fromHex('0174019c0167013a'));
    } else if (type === MR.REQ_TYPE_GET_ACCESS_LIST && (c.perms & 3) === PERM_ADMIN && data[5] === 0 && data[6] === 0) {
      const listed = Array.from(acl.values()).filter((x) => x.perms !== 0);
      c.lastReqTs = tag;
      if (listed.length > MAX_LISTED) return; // does not fit one packet: no answer
      body = concat(u32le(tag), ...listed.map((x) => concat(x.pub.subarray(0, 6), new Uint8Array([x.perms]))));
    } else {
      return;
    }
    c.lastReqTs = tag;
    const kind = type === MR.REQ_TYPE_GET_STATUS ? 'status' : type === MR.REQ_TYPE_GET_TELEMETRY_DATA ? 'telemetry' : 'list';
    if (opts.loseAnswers && fake.answersLost[kind] < (opts.loseAnswers[kind] || 0)) {
      fake.answersLost[kind]++;
      return;
    }
    sendAnswer(c, await seal(c, MR.PAYLOAD.RESPONSE, routeTo(c), body, widthTo(c, pkt)));
  };
  return fake;
}

module.exports = { createFakeRepeater, SEED_B };
